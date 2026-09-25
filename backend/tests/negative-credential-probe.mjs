/**
 * Negative-credential probe (Phase 8B/8C evidence).
 *
 * LABEL: INTEGRATION (real network calls, DELIBERATELY INVALID credentials).
 * Purpose: prove that live provider failure surfaces honestly — real HTTP
 * errors from Cloudinary and Gemini endpoints, no fabricated observations,
 * no silent mock fallback. This is NOT a success-path validation and makes
 * no claim that live integration works.
 *
 * Usage: node backend/tests/negative-credential-probe.mjs
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const providersDir = join(here, "..", "providers");

let pass = 0;
let fail = 0;
const report = (name, ok, detail) => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
};

const runProbe = (code, env) =>
  spawnSync(
    process.execPath,
    ["--input-type=module", "-e", code],
    { encoding: "utf8", env: { ...process.env, ...env }, timeout: 45000 },
  );

// --- Cloudinary: invalid credentials against the real endpoint --------------
{
  const code = `
    const { v2: cloudinary } = await import(${JSON.stringify(
      join(providersDir, "..", "..", "node_modules", "cloudinary", "lib", "index.js"),
    )}).catch(() => import("cloudinary"));
    cloudinary.config({
      cloud_name: "nonexistent-cloud-xyz",
      api_key: "000000000000000",
      api_secret: "not-a-real-secret",
    });
    try {
      await cloudinary.uploader.upload(
        "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAv/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABmX/9k=",
        { resource_type: "image", detection: "coco_v2", captioning: "cloudinary_ai" },
      );
      console.log("UNEXPECTED_SUCCESS");
    } catch (err) {
      console.log(JSON.stringify({
        name: err?.name,
        http_code: err?.http_code,
        message: String(err?.message ?? err).slice(0, 120),
      }));
    }
  `;
  const out = runProbe(code, {});
  let parsed = null;
  try { parsed = JSON.parse(out.stdout.trim().split("\n").pop() || "null"); } catch {}
  report(
    "cloudinary: invalid credentials -> real API error (no success fabrication)",
    Boolean(parsed && parsed.http_code >= 400 && parsed.http_code < 500),
    parsed ? `http_code=${parsed.http_code} msg="${parsed.message?.slice(0, 60)}"` : out.stderr?.slice(0, 100),
  );
  report(
    "cloudinary: error is authenticated-rejection class (401/403/404), not a crash",
    Boolean(parsed && [401, 403, 404].includes(parsed.http_code)),
    parsed ? String(parsed.http_code) : "no parse",
  );
}

// --- Gemini: invalid key against the real endpoint ---------------------------
{
  const code = `
    const { GoogleGenAI } = await import("@google/genai");
    const client = new GoogleGenAI({ apiKey: "AIzaINVALID0000000000000000000000000" });
    try {
      await client.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [{ role: "user", parts: [{ text: "ping" }] }],
        config: { maxOutputTokens: 10 },
      });
      console.log("UNEXPECTED_SUCCESS");
    } catch (err) {
      console.log(JSON.stringify({
        name: err?.name,
        status: err?.status ?? undefined,
        message: String(err?.message ?? err).slice(0, 140),
      }));
    }
  `;
  const out = runProbe(code, {});
  let parsed = null;
  try { parsed = JSON.parse(out.stdout.trim().split("\n").pop() || "null"); } catch {}
  report(
    "gemini: invalid API key -> real API error (no success fabrication)",
    Boolean(parsed && parsed.message && out.stdout.includes("UNEXPECTED_SUCCESS") === false),
    parsed ? `msg="${parsed.message?.slice(0, 60)}"` : out.stderr?.slice(0, 100),
  );
  report(
    "gemini: rejection is an auth-class error, surfaced not swallowed",
    Boolean(
      parsed &&
        (/API key|permission|auth|401|403|API_KEY|INVALID/i.test(parsed.message ?? "") ||
          parsed.status === 401 ||
          parsed.status === 403),
    ),
    parsed ? String(parsed.status ?? parsed.message?.slice(0, 60)) : "no parse",
  );
}

console.log(`\nnegative-credential-probe: ${pass} passed, ${fail} failed  (real network, invalid credentials — failure-path evidence only)`);
process.exit(fail === 0 ? 0 : 1);
