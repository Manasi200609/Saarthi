/**
 * SIEVE RUN TRACKER — durable run journal + background poller.
 *
 * Why this exists: POST /api/scrapes has no idempotency key and an accepted
 * call spends credits, so the run's session_id must be written down BEFORE any
 * polling or download happens. A crash can then resume polling the run it
 * already started instead of starting a duplicate.
 *
 * Conventions reused from the rest of Sarthi rather than adding a queue or a
 * second persistence system:
 *   - an in-memory store keyed by session, like WorldStateStore /
 *     NavigationSessionStore (with an optional write-through JSON journal so
 *     the session_id survives a restart)
 *   - node timers (setTimeout, unref'd) — the same timer primitive
 *     providers/geminiReasoner.js already uses for bounded work
 *   - deterministic state machines with honest terminal states, no fabricated
 *     "done"
 *
 * Plain JavaScript, no dependencies.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { SieveError, describeSchemaConformance } from "./sieveClient.js";

/** Poll the run as soon as it is queued, then back off to ~30s. Runs take
 * minutes (sometimes longer), so there are no short timeouts anywhere here. */
export const SIEVE_POLL_START_MS = 5000;
export const SIEVE_POLL_MAX_MS = 30000;

/** Run statuses that still need polling. Everything else is terminal. */
export const ACTIVE_RUN_STATUSES = ["starting", "queued", "running"];

/** Error codes that can never be fixed by polling again. */
const TERMINAL_ERROR_CODES = new Set([
  "INVALID_REQUEST",
  "UNAUTHORIZED",
  "INSUFFICIENT_CREDITS",
  "NOT_FOUND",
  "INVALID_PROVIDER_RESULT",
]);

function now() {
  return Date.now();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomId(prefix) {
  return (
    prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  );
}

export function makeRunRecord(atts = {}) {
  const at = Number.isFinite(atts.createdAt) ? atts.createdAt : now();
  return {
    runId: atts.runId || randomId("srun"),
    sessionId: atts.sessionId || null,
    status: atts.status || "starting",
    instruction: ats_string(atts.instruction),
    createdAt: at,
    updatedAt: at,
    /* backoff bookkeeping */
    pollMs: SIEVE_POLL_START_MS,
    nextPollAt: at + SIEVE_POLL_START_MS,
    pollAttempts: 0,
    errorStreak: 0,
    /* turn bookkeeping for follow-ups */
    turns: 0,
    turnsBeforeFollowUp: null,
    awaitingTurn: false,
    /* delivered payload */
    summary: null,
    result: null,
    files: [],
    schemaConformance: null,
    schemaVerdict: null,
    refusal: null,
    lastError: null,
  };
}

function ats_string(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Durable journal. With a storagePath every mutation is written atomically
 * (tmp + rename) so a crash mid-write cannot corrupt the file; without one it
 * is a plain in-memory store (tests).
 */
export class SieveRunStore {
  constructor(options = {}) {
    this.storagePath = options.storagePath || null;
    this.logger = options.logger || console;
    this._runs = new Map(); // runId -> record
    this._bySession = new Map(); // sessionId -> runId
    if (this.storagePath) this.load();
  }

  load() {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.storagePath, "utf8"));
    } catch (error) {
      if (error && error.code === "ENOENT") return; // first boot
      this.logger.error(
        "[sieve] could not read the run journal:",
        error && error.message ? error.message : error,
      );
      return;
    }

    const runs = Array.isArray(parsed) ? parsed : [];

    for (const raw of runs) {
      if (!raw || typeof raw !== "object" || typeof raw.runId !== "string") {
        continue;
      }
      const record = { ...makeRunRecord(raw), ...raw };
      /* A run recorded as "starting" with no session_id means the process died
       * between POST /api/scrapes and persisting the id. It must never be
       * auto-retried; it is left as an explicit unknown outcome for a human. */
      if (record.status === "starting" && !record.sessionId) {
        record.status = "unknown";
        record.lastError = {
          code: "SIEVE_UNKNOWN_OUTCOME",
          message:
            "process restarted before the run's session_id was recorded — the start may or may not have gone through; not retried",
        };
      }
      this._index(record);
    }
  }

  _index(record) {
    this._runs.set(record.runId, record);
    if (record.sessionId) {
      this._bySession.set(record.sessionId, record.runId);
    }
  }

  create(record) {
    this._index(record);
    this.save();
    return record;
  }

  get(sessionId) {
    const runId = this._bySession.get(String(sessionId));
    return runId ? this._runs.get(runId) || null : null;
  }

  list() {
    return [...this._runs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  update(record) {
    record.updatedAt = now();
    this._index(record);
    this.save();
    return record;
  }

  remove(sessionId) {
    const record = this.get(sessionId);
    if (!record) return false;
    this._runs.delete(record.runId);
    this._bySession.delete(record.sessionId);
    this.save();
    return true;
  }

  /** Runs that still need polling (always have a session_id). */
  activeRuns() {
    return this.list().filter(
      (run) =>
        typeof run.sessionId === "string" &&
        ACTIVE_RUN_STATUSES.indexOf(run.status) !== -1,
    );
  }

  save() {
    if (!this.storagePath) return;
    try {
      mkdirSync(dirname(this.storagePath), { recursive: true });
      const tmp = `${this.storagePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.list(), null, 2), "utf8");
      renameSync(tmp, this.storagePath);
    } catch (error) {
      this.logger.error(
        "[sieve] could not write the run journal:",
        error && error.message ? error.message : error,
      );
    }
  }
}

/** Public (guarded) view of a run for the API layer. */
export function publicRun(record) {
  if (!record) return null;
  return {
    runId: record.runId,
    sessionId: record.sessionId,
    status: record.status,
    active: ACTIVE_RUN_STATUSES.indexOf(record.status) !== -1,
    instruction: record.instruction,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    pollAttempts: record.pollAttempts,
    turns: record.turns,
    awaitingTurn: record.awaitingTurn,
    summary: record.summary,
    result: record.result,
    files: record.files,
    schemaConformance: record.schemaConformance,
    schemaVerdict: record.schemaVerdict,
    refusal: record.refusal,
    lastError: record.lastError,
  };
}

export class SieveRunTracker {
  /**
   * @param {object} atts
   * @param {import("./sieveClient.js").SieveClient} atts.client
   * @param {SieveRunStore} atts.store
   * @param {number} [atts.pollStartMs]
   * @param {number} [atts.pollMaxMs]
   * @param {number} [atts.turnRetryDelayMs] wait before resending after a 409
   * @param {number} [atts.maxTurnRetries]
   * @param {number} [atts.maxErrorStreak] consecutive poll errors before giving up
   * @param {object} [atts.logger]
   * @param {(ms:number)=>Promise<void>} [atts.sleep] injectable for tests
   */
  constructor(atts = {}) {
    if (!atts.client) throw new Error("SieveRunTracker requires a client");
    if (!atts.store) throw new Error("SieveRunTracker requires a store");

    this.client = atts.client;
    this.store = atts.store;
    this.pollStartMs =
      Number.isFinite(atts.pollStartMs) && atts.pollStartMs > 0
        ? atts.pollStartMs
        : SIEVE_POLL_START_MS;
    this.pollMaxMs =
      Number.isFinite(atts.pollMaxMs) && atts.pollMaxMs > 0
        ? atts.pollMaxMs
        : SIEVE_POLL_MAX_MS;
    this.turnRetryDelayMs =
      Number.isFinite(atts.turnRetryDelayMs) && atts.turnRetryDelayMs >= 0
        ? atts.turnRetryDelayMs
        : 5000;
    this.maxTurnRetries =
      Number.isInteger(atts.maxTurnRetries) && atts.maxTurnRetries >= 0
        ? atts.maxTurnRetries
        : 2;
    this.maxErrorStreak =
      Number.isInteger(atts.maxErrorStreak) && atts.maxErrorStreak > 0
        ? atts.maxErrorStreak
        : 20;
    this.logger = atts.logger || console;
    this.sleep = typeof atts.sleep === "function" ? atts.sleep : sleep;
    this._timer = null;
    this._ticking = false;
    this._stopped = true;
  }

  /** Begin polling: resume any runs persisted while active, then schedule. */
  start() {
    this._stopped = false;
    for (const run of this.store.activeRuns()) {
      run.nextPollAt = now();
      this.store.update(run);
    }
    this._schedule();
  }

  stop() {
    this._stopped = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  /**
   * Start a run. The record is persisted BEFORE the POST so a crash cannot
   * silently lose a start that may have succeeded; the API call itself is
   * never auto-retried (see SieveClient.startRun).
   */
  async startRun(atts = {}) {
    const record = makeRunRecord({
      status: "starting",
      instruction:
        typeof atts.instruction === "string" ? atts.instruction : null,
    });
    this.store.create(record);

    try {
      const started = await this.client.startRun(atts);
      record.sessionId = started.sessionId;
      record.status = "queued";
      record.pollMs = this.pollStartMs;
      record.nextPollAt = now() + this.pollStartMs;
      this.store.update(record);
      this._schedule();
      return publicRun(record);
    } catch (error) {
      this._applyError(record, error);
      this.store.update(record);
      throw error;
    }
  }

  /**
   * Send a follow-up turn, then poll until status is "done" AND the turn
   * count has advanced — otherwise a still-running previous answer would be
   * read as this turn's answer.
   */
  async sendFollowUp(sessionId, atts = {}) {
    const record = this.store.get(sessionId);
    if (!record) {
      throw new SieveError("NOT_FOUND", `unknown sieve run: ${sessionId}`);
    }

    /* Record the turn baseline FIRST. */
    record.turnsBeforeFollowUp = record.turns;
    record.awaitingTurn = true;
    this.store.update(record);

    let attempt = 0;
    for (;;) {
      try {
        await this.client.sendMessage(sessionId, atts);
        break;
      } catch (error) {
        /* 409: a turn is in flight. Wait, then resend the same turn. */
        if (
          error instanceof SieveError &&
          error.code === "TURN_IN_FLIGHT" &&
          attempt < this.maxTurnRetries
        ) {
          attempt += 1;
          await this.sleep(this.turnRetryDelayMs);
          continue;
        }
        record.awaitingTurn = false;
        this.store.update(record);
        throw error;
      }
    }

    record.status = "running";
    record.pollMs = this.pollStartMs;
    record.nextPollAt = now() + this.pollStartMs;
    this.store.update(record);
    this._schedule();
    return publicRun(record);
  }

  /** Poll one run once and fold the outcome into its record. */
  async pollOnce(sessionId) {
    const record = this.store.get(sessionId);
    if (!record || ACTIVE_RUN_STATUSES.indexOf(record.status) === -1) {
      return record;
    }

    let outcome;
    try {
      outcome = await this.client.getRun(sessionId, { maxRetries: 1 });
    } catch (error) {
      this._applyError(record, error);
      this.store.update(record);
      this._schedule();
      return record;
    }

    record.pollAttempts += 1;
    record.errorStreak = 0;

    if (outcome.state === "pending") {
      record.status = outcome.status === "queued" ? "queued" : "running";
      record.turns = Math.max(record.turns, outcome.turns || 0);
      this._backoff(record);
      this.store.update(record);
      this._schedule();
      return record;
    }

    if (outcome.state === "done") {
      const turnsAdvanced = (outcome.turns || 0) > (record.turnsBeforeFollowUp ?? 0);

      /* A follow-up must see the turn count move; a "done" with the old count
       * is the PREVIOUS answer, so keep polling. */
      if (record.awaitingTurn && !turnsAdvanced) {
        this._backoff(record);
        this.store.update(record);
        this._schedule();
        return record;
      }

      record.status = "done";
      record.awaitingTurn = false;
      record.summary = outcome.summary;
      record.result = outcome.result;
      record.files = outcome.files;
      record.schemaConformance = outcome.schemaConformance;
      record.schemaVerdict = describeSchemaConformance(outcome.schemaConformance);
      record.turns = Math.max(record.turns, outcome.turns || 0);
      this.store.update(record);
      this._schedule();
      return record;
    }

    /* outcome.state === "refused": terminal, the run never started. */
    record.status = "refused";
    record.awaitingTurn = false;
    record.refusal = outcome.refusal;
    this.store.update(record);
    this._schedule();
    return record;
  }

  /** Fold a failed exchange into the record's honest state. */
  _applyError(record, error) {
    const code = error && error.code ? error.code : "PROVIDER_UNAVAILABLE";
    const message = error && error.message ? error.message : String(error);

    record.lastError = { code, message };

    if (error && error.unknownOutcome) {
      /* Response never seen on a non-idempotent call: terminal and explicit. */
      record.status = "unknown";
      return;
    }

    if (TERMINAL_ERROR_CODES.has(code)) {
      record.status = "error";
      return;
    }

    /* Rate-limited / 5xx / network on an idempotent poll — keep going with
     * exponential backoff until the error streak is clearly hopeless. */
    record.errorStreak = (record.errorStreak || 0) + 1;
    if (record.errorStreak >= this.maxErrorStreak) {
      record.status = "error";
      return;
    }
    this._backoff(record);
  }

  _backoff(record) {
    record.pollMs = Math.min(
      Math.max(Math.round(record.pollMs * 1.5), this.pollStartMs),
      this.pollMaxMs,
    );
    if (typeof record.nextPollAt === "number" && record.pollMs < this.pollStartMs) {
      record.pollMs = this.pollStartMs;
    }
    record.nextPollAt = now() + record.pollMs;
  }

  _schedule() {
    if (this._stopped) return;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }

    const active = this.store.activeRuns();
    if (active.length === 0) return;

    let next = Infinity;
    for (const run of active) {
      next = Math.min(next, run.nextPollAt || 0);
    }

    const delay = Math.max(0, next - now());
    this._timer = setTimeout(() => {
      this._timer = null;
      this._tick();
    }, delay);

    if (this._timer && typeof this._timer.unref === "function") {
      this._timer.unref();
    }
  }

  async _tick() {
    if (this._stopped || this._ticking) return;
    this._ticking = true;
    try {
      const due = this.store
        .activeRuns()
        .filter((run) => (run.nextPollAt || 0) <= now());
      for (const run of due) {
        await this.pollOnce(run.sessionId);
      }
    } catch (error) {
      this.logger.error(
        "[sieve] poll tick failed:",
        error && error.message ? error.message : error,
      );
    } finally {
      this._ticking = false;
      this._schedule();
    }
  }
}
