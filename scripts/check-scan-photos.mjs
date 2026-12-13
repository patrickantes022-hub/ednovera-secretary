import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const folder = resolve(process.argv[2]);
const files = (await readdir(folder)).filter(name => /\.(jpg|png)$/i.test(name)).sort();
const args = process.argv.slice(3);
const keyFile = args.find(arg => !arg.startsWith("--"));
const video = args.find(arg => arg.startsWith("--video="))?.slice("--video=".length);
const resolution = video === "720p" ? [1280, 720] : video === "1080p" ? [1920, 1080] : undefined;
if (video && !resolution) throw new Error("Use --video=1080p or --video=720p.");
const key = keyFile ? JSON.parse(await readFile(resolve(keyFile), "utf8")) : [];
const server = await createServer({ configFile: false, ssr: { external: ["jsqr", "qrcode", "zxing-wasm", "zxing-wasm/reader"] }, appType: "custom", logLevel: "error",
  server: { middlewareMode: true, ws: false, watch: null } });
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
try {
  const { readSheet } = await server.ssrLoadModule("/src/omr/reader.ts");
  const page = await browser.newPage();
  for (const file of files) {
    const bytes = (await readFile(resolve(folder, file))).toString("base64");
    const photo = await page.evaluate(async ({ bytes, isPng, resolution }) => {
      const image = new Image();
      image.src = `data:image/${isPng ? "png" : "jpeg"};base64,${bytes}`;
      await image.decode();
      const [long, short] = resolution ?? [Infinity, Infinity];
      const [maxWidth, maxHeight] = image.width > image.height ? [long, short] : [short, long];
      const scale = Math.min(1, maxWidth / image.width, maxHeight / image.height);
      const canvas = Object.assign(document.createElement("canvas"), {
        width: Math.round(image.width * scale), height: Math.round(image.height * scale),
      });
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const chunks = [];
      for (let i = 0; i < pixels.length; i += 16384) chunks.push(String.fromCharCode(...pixels.subarray(i, i + 16384)));
      return { width: canvas.width, height: canvas.height, bytes: btoa(chunks.join("")) };
    }, { bytes, isPng: /\.png$/i.test(file), resolution });
    const times = [];
    const frame = { width: photo.width, height: photo.height, data: Buffer.from(photo.bytes, "base64") };
    let result;
    for (let i = 0; i < 6; i++) {
      result = readSheet(frame);
      if (i) times.push(result.ms);
    }
    times.sort((a, b) => a - b);
    if (!result.ok) {
      console.log(JSON.stringify({ file, width: photo.width, height: photo.height, medianMs: times[2], ...result }));
      if (key.length) process.exitCode = 1;
      continue;
    }
    const expected = key.find(({ config }) => config.version === (result.config.version ?? 1));
    const differences = expected?.answers.flatMap((answer, i) => {
      const item = result.items[i];
      const wanted = answer === "AB" ? "*" : answer;
      return item && (wanted.startsWith("?") ? item.confidence === "check"
        : item.confidence === "sure" && item.answer === wanted) ? [] : [i + 1];
    });
    if (key.length && (!expected || differences?.length || result.classNumber?.number !== expected.classNumber)) process.exitCode = 1;
    console.log(JSON.stringify({ file, width: photo.width, height: photo.height, config: result.config, medianMs: times[2], corners: result.corners,
      answers: result.items.map(({ answer }) => answer).join(""),
      checks: result.items.flatMap(({ confidence, answer }, i) => confidence === "check" || answer === "*" ? [i + 1] : []),
      number: result.classNumber, calibrationDifferences: differences }));
  }
} finally {
  await Promise.all([browser.close(), server.close()]);
}
