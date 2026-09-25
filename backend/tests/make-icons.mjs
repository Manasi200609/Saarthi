/**
 * PWA icon generator — pure Node (zlib), no image dependencies.
 * Draws the Sarthi symbol: a white cane (the internationally recognized
 * mobility symbol) with an accent grip, on the app's dark background.
 * Renders every required size into public/icons/.
 *
 * Usage: node backend/tests/make-icons.mjs
 */
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "frontend", "public", "icons");
mkdirSync(outDir, { recursive: true });

// Brand palette (matches client/styles.css :root)
const BG = [11, 15, 14]; // --bg #0B0F0E
const CANE = [232, 236, 235]; // --text #E8ECEB
const ACCENT = [211, 242, 106]; // --accent #D3F26A

const SUPERSAMPLE = 4; // 4x4 samples per pixel for smooth edges

/** Signed-distance coverage of the Sarthi mark at normalized coords (0..1). */
function markCoverage(px, py) {
  // Sample points: cane shaft (line), grip (thick accent segment), tip dot.
  const shaftX1 = 0.335, shaftY1 = 0.82, shaftX2 = 0.665, shaftY2 = 0.2;
  const gripT0 = 0.0, gripT1 = 0.16; // near the top end (handle)
  const halfShaft = 0.032;
  const halfGrip = 0.062;
  const tipR = 0.055;

  const samples = [];
  for (let sy = 0; sy < SUPERSAMPLE; sy++) {
    for (let sx = 0; sx < SUPERSAMPLE; sx++) {
      samples.push([
        px + (sx + 0.5) / SUPERSAMPLE,
        py + (sy + 0.5) / SUPERSAMPLE,
      ]);
    }
  }

  let cane = 0;
  let accent = 0;
  for (const [x, y] of samples) {
    // Distance from point to the shaft segment.
    const dx = shaftX2 - shaftX1;
    const dy = shaftY2 - shaftY1;
    const len2 = dx * dx + dy * dy;
    let t = ((x - shaftX1) * dx + (y - shaftY1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const projX = shaftX1 + t * dx;
    const projY = shaftY1 + t * dy;
    const dist = Math.hypot(x - projX, y - projY);

    if (dist <= halfShaft) cane = 1;
    if (t >= gripT0 && t <= gripT1 && dist <= halfGrip) accent = 1;
    if (Math.hypot(x - shaftX2, y - shaftY2) <= tipR) accent = 1;
  }
  return { cane, accent };
}

/** Render one RGBA buffer of size x size. */
function render(size) {
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(size * 4);
    for (let x = 0; x < size; x++) {
      const { cane, accent } = markCoverage(x / size, y / size);
      let r = BG[0], g = BG[1], b = BG[2];
      if (cane) { r = CANE[0]; g = CANE[1]; b = CANE[2]; }
      if (accent) { r = ACCENT[0]; g = ACCENT[1]; b = ACCENT[2]; }
      row[x * 4] = r;
      row[x * 4 + 1] = g;
      row[x * 4 + 2] = b;
      row[x * 4 + 3] = 255;
    }
    rows.push(row);
  }
  return Buffer.concat(rows);
}

// --- Minimal PNG encoder -----------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(raw, size) {
  const stride = size * 4;
  const withFilter = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    withFilter[y * (stride + 1)] = 0; // filter: none
    raw.copy(withFilter, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(withFilter, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// --- Render all required sizes ------------------------------------------------
const ICONS = [
  { name: "icon-192.png", size: 192, purpose: "any" },
  { name: "icon-512.png", size: 512, purpose: "any" },
  { name: "icon-maskable-192.png", size: 192, purpose: "maskable" },
  { name: "icon-maskable-512.png", size: 512, purpose: "maskable" },
  { name: "apple-touch-icon.png", size: 180, purpose: "any" },
];

for (const icon of ICONS) {
  const png = encodePng(render(icon.size), icon.size);
  writeFileSync(join(outDir, icon.name), png);
  console.log(`wrote public/icons/${icon.name} (${png.length} bytes, ${icon.size}x${icon.size}, ${icon.purpose})`);
}
console.log("done.");
