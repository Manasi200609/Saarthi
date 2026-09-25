/**
 * Phase 4 focused checks — PWA foundation.
 * Served-output level: manifest validity, icons, service worker syntax and
 * runtime caching behavior against a running server. No browser needed for
 * the API-level parts; SW runtime is exercised via the server responses.
 *
 * Usage: node backend/tests/phase4.mjs [baseUrl]
 */
const base = process.argv[2] ?? "http://localhost:8787";
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "frontend");
let pass = 0;
let fail = 0;
function report(name, ok, detail) {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

// --- manifest: file-level ----------------------------------------------------
const manifestPath = join(root, "public", "manifest.webmanifest");
report("manifest exists", existsSync(manifestPath));
let manifest = null;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (e) {
  report("manifest parses as JSON", false, String(e));
}
if (manifest) {
  report("manifest parses as JSON", true);
  report("name/short_name present", Boolean(manifest.name && manifest.short_name));
  report("display standalone", manifest.display === "standalone");
  report("start_url and scope set", manifest.start_url === "/" && manifest.scope === "/");
  report(
    "theme/background colors set",
    typeof manifest.theme_color === "string" && typeof manifest.background_color === "string",
  );
  const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
  report("at least one 512px icon", icons.some((i) => String(i.sizes).includes("512")));
  report("maskable icon present", icons.some((i) => i.purpose === "maskable"));
  for (const icon of icons) {
    const p = join(root, "public", icon.src);
    report(`icon file exists: ${icon.src}`, existsSync(p));
  }
}

// --- service worker: syntax ---------------------------------------------------
const swPath = join(root, "public", "sw.js");
const swCheck = spawnSync(process.execPath, ["--check", swPath], { encoding: "utf8" });
report("sw.js syntax valid", swCheck.status === 0, swCheck.stderr?.split("\n")[0]);

const swSource = readFileSync(swPath, "utf8");
report("sw never caches /api", !/cache\.put\([^)]*api/i.test(swSource) && /startsWith\("\/api\/"\)/.test(swSource));
report("sw never skipWaiting", !/skipWaiting\s*\(/.test(swSource));

// --- index.html linking --------------------------------------------------------
const html = readFileSync(join(root, "index.html"), "utf8");
report("manifest linked in index.html", html.includes('rel="manifest"'));
report("apple-touch-icon linked", html.includes("apple-touch-icon"));
report("viewport-fit=cover (safe areas)", html.includes("viewport-fit=cover"));

// --- served-output checks (requires built client or vite dev) ------------------
const fetchText = async (path) => {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, text: await res.text(), res };
};

try {
  const m = await fetchText("/manifest.webmanifest");
  report("manifest served 200", m.status === 200);
  const served = JSON.parse(m.text);
  report("served manifest is valid JSON with icons", Array.isArray(served.icons) && served.icons.length >= 4);

  const sw = await fetchText("/sw.js");
  report("service worker served 200", sw.status === 200);
  report(
    "sw served with JS content type",
    (sw.res.headers.get("content-type") || "").includes("javascript"),
  );

  const iconRes = await fetch(`${base}/icons/icon-512.png`);
  report("icon served 200", iconRes.status === 200);
  const png = Buffer.from(await iconRes.arrayBuffer());
  report(
    "icon is a real PNG (signature)",
    png.length > 8 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47,
  );

  const shell = await fetchText("/");
  report("app shell served 200", shell.status === 200);
} catch (e) {
  report("served-output checks", false, `server unreachable: ${e}`);
}

console.log(`\nphase4: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
