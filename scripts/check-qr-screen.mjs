import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import { createServer } from "vite";
import jsQR from "jsqr";
import { prepareZXingModule } from "zxing-wasm/reader";
import { readZxingQr } from "../src/qrDecodeEngine.ts";

const appRoot = fileURLToPath(new URL("../../app/", import.meta.url));
const vectors = JSON.parse(readFileSync(new URL("../format/TEST_VECTORS.json", import.meta.url), "utf8"));
const sets = [
  ["setup", vectors.setup70.parts],
  ["answer session", vectors.answerSheets.session70.parts],
  ["scores request", vectors.scores.request.parts],
];
const conditions = [
  { name: "clear", size: 210, angle: 0.04, blur: 0.55, interference: 16, glare: 0.06 },
  { name: "small with glare", size: 135, angle: -0.08, blur: 0.75, interference: 26, glare: 0.28 },
];

const entry = `
import React from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SecretaryQrParts } from "/src/components/attendance/SecretaryQr.tsx";
import "/src/App.css";
const root = createRoot(document.getElementById("root"));
window.showFixture = (text) => flushSync(() =>
  root.render(React.createElement(SecretaryQrParts, { parts: [text], part: 0, onPart() {}, label: "Fictional" })));
`;

// Project the screenshot into the same centre crop used for a 1280×720 camera. The crop stays at native pixel size.
function cameraCrop(png, { size, angle, blur, interference, glare }) {
  const source = PNG.sync.read(png);
  const side = Math.round(Math.min(1280, 720) * 0.72);
  const pixels = new Uint8ClampedArray(side * side * 4);
  const centre = side / 2;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  function intensity(x, y) {
    const dx = x - centre - 0.31, dy = y - centre + 0.47;
    const u = (dx * cos - dy * sin) / (size * (1 + dy / (side * 8))) + 0.5;
    const v = (dx * sin + dy * cos) / size + 0.5;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return 235;
    return source.data[(Math.floor(v * source.height) * source.width + Math.floor(u * source.width)) * 4];
  }
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) {
      const optical = (4 * intensity(x, y) + intensity(x - blur, y) + intensity(x + blur, y)
        + intensity(x, y - blur) + intensity(x, y + blur)) / 8;
      const moire = interference * (0.6 * Math.sin(x * 1.69 + y * 0.38) + 0.4 * Math.cos(x * 0.6 - y * 1.16));
      const wash = glare * Math.exp(-((x - centre + size / 4) ** 2 + (y - centre + size / 6) ** 2) / (size * size * 0.12));
      const value = optical * (1 - wash) + 255 * wash + moire;
      const i = (y * side + x) * 4;
      pixels[i] = pixels[i + 1] = pixels[i + 2] = value;
      pixels[i + 3] = 255;
    }
  }
  return { data: pixels, width: side, height: side };
}

const require = createRequire(import.meta.url);
await prepareZXingModule({ overrides: { wasmBinary: readFileSync(require.resolve("zxing-wasm/reader/zxing_reader.wasm")) }, fireImmediately: true });
const server = await createServer({
  root: appRoot, logLevel: "error", server: { host: "127.0.0.1", port: 1497, strictPort: true },
  plugins: [{
    name: "fictional-qr-screen",
    resolveId(id) { if (id === "virtual:qr-screen") return "\0" + id; },
    load(id) { if (id === "\0virtual:qr-screen") return entry; },
    configureServer(vite) {
      vite.middlewares.use(async (request, response, next) => {
        if (request.url !== "/__qr-screen") return next();
        response.setHeader("Content-Type", "text/html");
        response.end(await vite.transformIndexHtml(request.url,
          '<div id="root" style="width:100%"></div><script type="module" src="/@id/__x00__virtual:qr-screen"></script>'));
      });
    },
  }],
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge", headless: true });
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 720 }, reducedMotion: "reduce" });
  await desktop.goto("http://127.0.0.1:1497/__qr-screen");
  await desktop.waitForFunction(() => typeof window.showFixture === "function");
  const device = await browser.newPage();
  await device.goto("http://127.0.0.1:1497/__qr-screen");
  const nativeWorker = await device.evaluate(async () => {
    const source = `onmessage = async ({ data }) => {
      try {
        if (!self.BarcodeDetector || !(await BarcodeDetector.getSupportedFormats()).includes("qr_code")) return postMessage({ available: false });
        const reader = new BarcodeDetector({ formats: ["qr_code"] });
        if (!data) return postMessage({ available: true });
        const image = new ImageData(Uint8ClampedArray.from(atob(data.base64), c => c.charCodeAt(0)), data.side, data.side);
        postMessage({ available: true, text: (await reader.detect(image))[0]?.rawValue ?? null });
      } catch (error) { postMessage({ available: false, error: error.name }); }
    };`;
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    window.nativeQrBench = new Worker(url);
    URL.revokeObjectURL(url);
    return new Promise(resolve => {
      window.nativeQrBench.onmessage = event => resolve(event.data);
      window.nativeQrBench.postMessage(null);
    });
  });
  const results = [];
  for (const [width, height] of [[1280, 720], [1920, 1080]]) {
    await desktop.setViewportSize({ width, height });
    for (const [kind, parts] of sets) {
      const frames = [];
      for (const part of parts) {
        await desktop.evaluate(value => window.showFixture(value), part);
        const svg = desktop.locator("[data-qr-carousel] svg");
        const bounds = await svg.boundingBox();
        assert.ok(bounds.width >= 360);
        frames.push({ part, png: await svg.screenshot({ animations: "disabled" }) });
      }
      for (const condition of conditions) {
        let zxing = 0, legacy = 0, native = 0, wrong = 0;
        for (const { part, png } of frames) {
          const frame = cameraCrop(png, condition);
          const zxingText = await readZxingQr(frame);
          const legacyText = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: "dontInvert" })?.data;
          if (nativeWorker.available) {
            const detected = await device.evaluate(data => new Promise(resolve => {
              window.nativeQrBench.onmessage = event => resolve(event.data);
              window.nativeQrBench.postMessage(data);
            }), { base64: Buffer.from(frame.data).toString("base64"), side: frame.width });
            if (detected.text === part) native++;
            else if (detected.text) wrong++;
          }
          if (zxingText === part) zxing++;
          else if (zxingText) wrong++;
          if (legacyText === part) legacy++;
          else if (legacyText) wrong++;
        }
        assert.equal(wrong, 0);
        if (condition.name === "clear") assert.equal(zxing, parts.length);
        results.push({ window: width + "x" + height, kind, condition: condition.name, total: parts.length, zxing, legacy,
          native: nativeWorker.available ? native : "unavailable", wrong });
      }
    }
  }
  console.table(results);
  console.log(JSON.stringify({ nativeWorker, results }));
} finally {
  await browser?.close();
  await server.close();
}
