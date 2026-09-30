/**
 * SIEVE SCRAPE API CLIENT — server-side only.
 *
 * Talks to https://scrape.usesieve.com with Authorization: Bearer $SIEVE_API_KEY.
 * The key has full account access and no scopes, so this module lives on the
 * server: it is never imported by the frontend and never logs the key.
 *
 * Reuses the project's existing I/O conventions rather than adding a second
 * HTTP stack:
 *   - global fetch with an injectable fetchImpl seam for hermetic tests
 *     (same pattern as providers/orsPlaces.js)
 *   - providers/geminiReasoner.js withTimeout bounds every request
 *
 * Contract guarantees encoded here:
 *   - buildScrapeRequest() validates and shapes the request body; it defaults
 *     compliance_mode to "regular" and never sends "yolo" unless asked.
 *   - startRun() (POST /api/scrapes) is NOT retried on a timeout/network
 *     error: the first call may already have succeeded and accepted calls
 *     spend credits. Such failures are reported as SIEVE_UNKNOWN_OUTCOME.
 *   - 429/5xx after a POST mean no run was created, so they are marked
 *     retryable-safe (runs.retryable === true).
 *   - getRun() (GET, idempotent) retries 5xx/network with exponential backoff.
 *   - interpretRun() maps the run status honestly: running/queued keep
 *     polling, done delivers the payload, refused is terminal, anything else
 *     is an error — never a fake "done".
 *   - a "fail" schema_conformance is surfaced, never presented as clean data.
 *
 * Plain JavaScript, no dependencies.
 */

import { withTimeout } from "../providers/geminiReasoner.js";

export const SIEVE_DEFAULT_BASE_URL = "https://scrape.usesieve.com";

/** Run statuses the polling contract defines. */
export const SIEVE_RUN_STATES = ["queued", "running", "done", "refused"];

export const COMPLIANCE_MODES = ["conservative", "regular", "yolo"];
export const TABLE_SHAPES = ["long", "wide"];

export const MAX_OUTPUT_SCHEMA_BYTES = 32 * 1024;
export const MAX_FIELDS = 200;
export const MAX_TARGET_URLS = 50;

export const DEFAULT_TIMEOUT_MS = 30000;

/**
 * Every failure has a deterministic code and an honest retryability flag.
 * unknownOutcome is true only for a non-idempotent call whose response was
 * never seen — the caller must NOT retry it.
 */
export class SieveError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "SieveError";
    this.code = code;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.retryable = Boolean(options.retryable);
    this.unknownOutcome = Boolean(options.unknownOutcome);
    this.detail = options.detail;
  }
}

/* -------------------------------------------------------------------------- */
/* Request building                                                           */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isHttpUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validate + shape the body for POST /api/scrapes (and the /messages
 * follow-up, which accepts the same fields). Throws SieveError
 * INVALID_REQUEST for bad input — those never reach the network.
 */
export function buildScrapeRequest(atts) {
  const input = atts && typeof atts === "object" ? atts : {};

  const instruction =
    typeof input.instruction === "string" ? input.instruction.trim() : "";

  if (instruction.length === 0) {
    throw new SieveError(
      "INVALID_REQUEST",
      "instruction is required (plain-language description of what to scrape)",
    );
  }

  const body = { instruction };

  if (input.target_urls !== undefined) {
    if (!Array.isArray(input.target_urls)) {
      throw new SieveError("INVALID_REQUEST", "target_urls must be an array");
    }
    if (input.target_urls.length > MAX_TARGET_URLS) {
      throw new SieveError(
        "INVALID_REQUEST",
        `target_urls must contain at most ${MAX_TARGET_URLS} entries`,
      );
    }
    const urls = [];
    for (const url of input.target_urls) {
      if (!isHttpUrl(url)) {
        throw new SieveError(
          "INVALID_REQUEST",
          `target_urls entries must be public http(s) URLs: ${String(url)}`,
        );
      }
      urls.push(url);
    }
    body.target_urls = urls;
  }

  if (input.fields !== undefined) {
    if (!Array.isArray(input.fields)) {
      throw new SieveError("INVALID_REQUEST", "fields must be an array");
    }
    if (input.fields.length > MAX_FIELDS) {
      throw new SieveError(
        "INVALID_REQUEST",
        `fields must contain at most ${MAX_FIELDS} entries`,
      );
    }
    body.fields = input.fields.map((field) => String(field));
  }

  if (input.schema !== undefined) {
    if (!isPlainObject(input.schema)) {
      throw new SieveError("INVALID_REQUEST", "schema must be a JSON object");
    }
    body.schema = input.schema;
  }

  if (input.output_schema !== undefined) {
    if (!isPlainObject(input.output_schema)) {
      throw new SieveError(
        "INVALID_REQUEST",
        "output_schema must be a JSON object (JSON Schema 2020-12)",
      );
    }
    const bytes = Buffer.byteLength(JSON.stringify(input.output_schema), "utf8");
    if (bytes > MAX_OUTPUT_SCHEMA_BYTES) {
      throw new SieveError(
        "INVALID_REQUEST",
        `output_schema exceeds ${MAX_OUTPUT_SCHEMA_BYTES} bytes (${bytes})`,
      );
    }
    body.output_schema = input.output_schema;
  }

  if (input.table_shape !== undefined) {
    if (TABLE_SHAPES.indexOf(input.table_shape) === -1) {
      throw new SieveError(
        "INVALID_REQUEST",
        `table_shape must be one of [${TABLE_SHAPES.join(", ")}]`,
      );
    }
    body.table_shape = input.table_shape;
  }

  if (input.compliance_mode !== undefined) {
    if (COMPLIANCE_MODES.indexOf(input.compliance_mode) === -1) {
      throw new SieveError(
        "INVALID_REQUEST",
        `compliance_mode must be one of [${COMPLIANCE_MODES.join(", ")}]`,
      );
    }
    body.compliance_mode = input.compliance_mode;
  } else {
    /* "regular" unless the user explicitly chose otherwise. "yolo" relaxes
     * the site-access policy and is the user's call, never a default. */
    body.compliance_mode = "regular";
  }

  return body;
}

/* -------------------------------------------------------------------------- */
/* Response handling                                                          */
/* -------------------------------------------------------------------------- */

/** Conversation turn count, accepting either a count or a list. */
export function turnsCount(payload) {
  if (!payload || typeof payload !== "object") return 0;
  const turns = payload.turns;
  if (Array.isArray(turns)) return turns.length;
  if (typeof turns === "number" && Number.isFinite(turns)) return turns;
  return 0;
}

function normalizeFiles(payload) {
  const files = Array.isArray(payload?.files) ? payload.files : [];
  return files
    .filter((file) => file && typeof file === "object" && file.url)
    .map((file) => ({
      name: String(file.name ?? ""),
      size: Number.isFinite(Number(file.size)) ? Number(file.size) : null,
      ext: file.ext === undefined ? null : String(file.ext),
      url: String(file.url),
    }));
}

/**
 * The run's delivered payload. schema_conformance is preserved verbatim so
 * callers can refuse to present a "fail" as clean data.
 */
function normalizeDone(payload) {
  return {
    state: "done",
    status: "done",
    summary: payload.summary ?? null,
    result: payload.result ?? null,
    files: normalizeFiles(payload),
    schemaConformance: payload.schema_conformance ?? null,
    turns: turnsCount(payload),
  };
}

/**
 * Map a GET /api/scrapes/<id> body to an honest run state.
 *
 * running/queued  -> keep polling
 * done            -> payload delivered
 * refused         -> terminal: the run never started; refusal.code says why
 * anything else   -> error (never silently treated as done)
 */
export function interpretRun(payload) {
  if (!isPlainObject(payload)) {
    throw new SieveError(
      "INVALID_PROVIDER_RESULT",
      "sieve run response is not an object",
    );
  }

  const status = String(payload.status ?? "");

  if (status === "running" || status === "queued") {
    return { state: "pending", status, turns: turnsCount(payload) };
  }

  if (status === "done") {
    return normalizeDone(payload);
  }

  if (status === "refused") {
    const refusal = isPlainObject(payload.refusal)
      ? payload.refusal
      : { code: "refused" };
    return {
      state: "refused",
      status: "refused",
      refusal: {
        code: typeof refusal.code === "string" ? refusal.code : "refused",
        message:
          typeof refusal.message === "string" ? refusal.message : undefined,
        quota: refusal.quota,
      },
      turns: turnsCount(payload),
    };
  }

  throw new SieveError(
    "INVALID_PROVIDER_RESULT",
    `sieve returned an unknown run status: ${status || "(missing)"}`,
  );
}

/** Human-facing verdict for a schema_conformance object (never overstates). */
export function describeSchemaConformance(conformance) {
  const status = conformance?.status;
  if (status === "pass") return "validated";
  if (status === "partial") {
    return "partially validated — declared columns missing, no violations found";
  }
  if (status === "fail") {
    return "NOT conforming — do not treat this output as clean data";
  }
  if (status === "not_checkable") return "no schema check available";
  if (status === "no_artifact") return "no artifact to check";
  return "unverified";
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                              */
/* -------------------------------------------------------------------------- */

function retryAfterMs(response) {
  const header = response?.headers?.get?.("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.round(seconds * 1000);
}

function errorDetail(text) {
  if (!text) return "";
  try {
    const parsed = JSON.parse(text);
    const message =
      parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? parsed?.detail;
    if (typeof message === "string" && message.length > 0) {
      return message.slice(0, 300);
    }
  } catch {
    /* Non-JSON body — the raw text is the detail. */
  }
  return String(text).slice(0, 300);
}

/**
 * Map an HTTP failure to a deterministic SieveError.
 * 400 -> fix the request, never retry.
 * 401 -> key missing/revoked; 402 -> out of credits; 404 -> not found/not theirs.
 * 429 -> wait Retry-After (retryable); 5xx -> retry with backoff (retryable).
 */
function mapHttpError(status, detail, response) {
  const suffix = detail ? `: ${detail}` : "";

  switch (status) {
    case 400:
      return new SieveError(
        "INVALID_REQUEST",
        `sieve rejected the request (HTTP 400)${suffix}`,
        { status },
      );
    case 401:
      return new SieveError(
        "UNAUTHORIZED",
        `sieve API key is missing or revoked (HTTP 401)${suffix}`,
        { status },
      );
    case 403:
      return new SieveError(
        "UNAUTHORIZED",
        `sieve denied access (HTTP 403)${suffix}`,
        { status },
      );
    case 402:
      return new SieveError(
        "INSUFFICIENT_CREDITS",
        `sieve account is out of credits (HTTP 402)${suffix}`,
        { status },
      );
    case 404:
      return new SieveError(
        "NOT_FOUND",
        `sieve resource not found or not owned by this key (HTTP 404)${suffix}`,
        { status },
      );
    case 409:
      return new SieveError(
        "TURN_IN_FLIGHT",
        `sieve already has a turn in flight for this run (HTTP 409)${suffix}`,
        { status },
      );
    case 429:
      return new SieveError(
        "RATE_LIMITED",
        `sieve rate limited the request (HTTP 429)${suffix}`,
        { status, retryable: true, retryAfterMs: retryAfterMs(response) },
      );
    default:
      if (status >= 500) {
        return new SieveError(
          "PROVIDER_UNAVAILABLE",
          `sieve server error (HTTP ${status})${suffix}`,
          { status, retryable: true },
        );
      }
      return new SieveError(
        "PROVIDER_UNAVAILABLE",
        `sieve request failed (HTTP ${status})${suffix}`,
        { status },
      );
  }
}

/* -------------------------------------------------------------------------- */
/* Client                                                                     */
/* -------------------------------------------------------------------------- */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SieveClient {
  /**
   * @param {object} atts
   * @param {string} atts.apiKey SIEVE_API_KEY (server-side only; never logged)
   * @param {string} [atts.baseUrl] override for tests / fixture servers
   * @param {typeof fetch} [atts.fetchImpl] hermetic test seam
   * @param {number} [atts.timeoutMs]
   * @param {(ms:number)=>Promise<void>} [atts.sleep] injectable backoff sleep
   */
  constructor(atts = {}) {
    const apiKey = typeof atts.apiKey === "string" ? atts.apiKey.trim() : "";
    if (apiKey.length === 0) {
      throw new Error(
        "SIEVE_API_KEY is missing — cannot construct SieveClient",
      );
    }

    this.apiKey = apiKey;
    this.baseUrl = String(atts.baseUrl || SIEVE_DEFAULT_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.fetchImpl = atts.fetchImpl || fetch;
    this.timeoutMs =
      Number.isFinite(atts.timeoutMs) && atts.timeoutMs > 0
        ? atts.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    this.sleep = typeof atts.sleep === "function" ? atts.sleep : sleep;
  }

  /**
   * One HTTP exchange. `idempotent` states whether a lost response may be
   * retried: GETs are safe; POST /api/scrapes is NOT.
   */
  async _request(method, path, atts = {}) {
    const { body, idempotent = false } = atts;
    const url = `${this.baseUrl}${path}`;

    let response;

    try {
      response = await withTimeout(
        () =>
          this.fetchImpl(url, {
            method,
            headers: {
              Authorization: `Bearer ${this.apiKey}`,
              ...(body !== undefined
                ? { "Content-Type": "application/json" }
                : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
          }),
        this.timeoutMs,
        "sieve",
      );
    } catch (error) {
      const reason = error && error.message ? error.message : String(error);
      throw new SieveError(
        idempotent ? "SIEVE_UNREACHABLE" : "SIEVE_UNKNOWN_OUTCOME",
        idempotent
          ? `sieve ${method} ${path} failed: ${reason}`
          : `sieve ${method} ${path} did not answer; the run may or may not have started: ${reason}`,
        { retryable: idempotent, unknownOutcome: !idempotent },
      );
    }

    const text = await response.text().catch(() => "");

    if (!response.ok) {
      throw mapHttpError(response.status, errorDetail(text), response);
    }

    try {
      return text ? JSON.parse(text) : {};
    } catch (error) {
      throw new SieveError(
        "INVALID_PROVIDER_RESULT",
        `sieve returned non-JSON body: ${error && error.message ? error.message : error}`,
      );
    }
  }

  /**
   * POST /api/scrapes — start a run.
   *
   * NEVER auto-retried: accepted calls spend credits and the API has no
   * idempotency key, so a timeout/network error is reported as
   * SIEVE_UNKNOWN_OUTCOME (unknownOutcome: true) and the caller must not
   * resend. 429/5xx responses throw SieveError with retryable: true because
   * no run was created.
   *
   * @returns {Promise<{sessionId: string, status: "queued", poll: string|null}>}
   */
  async startRun(atts) {
    const body = buildScrapeRequest(atts);
    const payload = await this._request("POST", "/api/scrapes", { body });

    if (!isPlainObject(payload)) {
      throw new SieveError(
        "INVALID_PROVIDER_RESULT",
        "sieve start response is not an object",
      );
    }

    const sessionId = String(payload.session_id ?? "");
    if (payload.status !== "queued" || sessionId.length === 0) {
      throw new SieveError(
        "INVALID_PROVIDER_RESULT",
        `sieve start response was not a queued run: ${JSON.stringify(payload).slice(0, 200)}`,
      );
    }

    return {
      sessionId,
      status: "queued",
      poll:
        typeof payload.poll === "string"
          ? payload.poll
          : `/api/scrapes/${sessionId}`,
    };
  }

  /**
   * POST /api/scrapes/<id>/messages — a follow-up turn. Same non-retry rule
   * as startRun (the turn may already have been recorded). 409 surfaces as
   * TURN_IN_FLIGHT so the caller waits and resends.
   */
  async sendMessage(sessionId, atts) {
    const id = encodeURIComponent(String(sessionId || ""));
    if (id.length === 0) {
      throw new SieveError("INVALID_REQUEST", "sessionId is required");
    }
    const body = buildScrapeRequest(atts);
    return this._request("POST", `/api/scrapes/${id}/messages`, { body });
  }

  /** GET /api/scrapes/<id> with exponential backoff on 5xx/network. */
  async getRun(sessionId, options = {}) {
    const id = encodeURIComponent(String(sessionId || ""));
    if (id.length === 0) {
      throw new SieveError("INVALID_REQUEST", "sessionId is required");
    }

    const maxRetries =
      Number.isInteger(options.maxRetries) && options.maxRetries >= 0
        ? options.maxRetries
        : 2;
    const baseDelayMs =
      Number.isFinite(options.baseDelayMs) && options.baseDelayMs > 0
        ? options.baseDelayMs
        : 500;

    let attempt = 0;
    for (;;) {
      try {
        const payload = await this._request(
          "GET",
          `/api/scrapes/${id}`,
          { idempotent: true },
        );
        return interpretRun(payload);
      } catch (error) {
        const retryable =
          error instanceof SieveError && error.retryable === true;
        if (!retryable || attempt >= maxRetries) throw error;
        await this.sleep(baseDelayMs * 2 ** attempt);
        attempt += 1;
      }
    }
  }

  /** GET /api/me/credits — plan, limit, used, remaining. */
  async getCredits() {
    return this._request("GET", "/api/me/credits", { idempotent: true });
  }

  /**
   * Download a delivered file. files[].url is relative: prefix the base URL
   * and send the Bearer header.
   */
  async downloadFile(file) {
    const relative = file && file.url ? String(file.url) : "";
    if (relative.length === 0) {
      throw new SieveError("INVALID_REQUEST", "file.url is required");
    }

    const url = /^https?:\/\//i.test(relative)
      ? relative
      : `${this.baseUrl}${relative.startsWith("/") ? "" : "/"}${relative}`;

    let response;
    try {
      response = await withTimeout(
        () =>
          this.fetchImpl(url, {
            method: "GET",
            headers: { Authorization: `Bearer ${this.apiKey}` },
          }),
        this.timeoutMs,
        "sieve file",
      );
    } catch (error) {
      throw new SieveError(
        "SIEVE_UNREACHABLE",
        `sieve file download failed: ${error && error.message ? error.message : error}`,
        { retryable: true },
      );
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw mapHttpError(
        response.status,
        errorDetail(text),
        response,
      );
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    return {
      name: String(file.name ?? ""),
      contentType: response.headers?.get?.("content-type") || undefined,
      bytes: buffer,
    };
  }
}
