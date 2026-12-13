import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import qrcode from "../../app/src/vendor/qrcode-generator/qrcode.esm.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const server = await createServer({
  root, configFile: false, appType: "custom", logLevel: "error",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
const load = name => server.ssrLoadModule(name);
const ppm = 7;
const examples = 4;
const conditions = {
  clean: { fill: "dark" },
  "rotate +5°": { rot: 5, fill: "pencil", noise: 1.6 },
  "rotate −5°": { rot: -5, fill: "pencil", noise: 1.6 },
  perspective: { keystone: 0.19, tilt: 0.13, rot: 3, fill: "pencil", clutter: true },
  "uneven light": { gradient: 0.33, shadow: 0.43, gain: 0.78, noise: 2.1, fill: "pencil" },
  "soft blur": { blur: 1.25, noise: 1.4, fill: "pencil" },
  "light shading": { fill: "light", noise: 1.7 },
  "partial shading": { rot: -5, keystone: 0.10, fill: "pencil", partial: true },
  erasure: { rot: 5, gradient: 0.20, fill: "pencil", erasure: true },
  "hard shadow": { hardShadow: true, fill: "pencil" },
};

function withQr(svg, area, value) {
  const qr = qrcode(0, "M");
  qr.addData(value, "Byte");
  qr.make();
  const count = qr.getModuleCount();
  const path = [];
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) path.push("M" + (col + 4) + " " + (row + 4) + "h1v1h-1z");
    }
  }
  return svg.replace(/<g id="learner-qr-slot"[^>]*>[\s\S]*?<\/g>/, [
    '<svg x="' + area.x + '" y="' + area.y + '" width="' + area.size + '" height="' + area.size +
      '" viewBox="0 0 ' + (count + 8) + ' ' + (count + 8) + '" shape-rendering="crispEdges">',
    '<path d="' + path.join("") + '"/></svg>',
  ].join(""));
}

let browser;
try {
  const [{ readSheet, precheck }, { buildLayout, LETTERS, sheetGeometry, sheetItemLimit },
    { sheetSvg }, { makeRng }, synth, { createAutoCapture }, { sheetPreviewSize }, { toGray }] = await Promise.all([
    load("/src/omr/reader.ts"), load("/src/omr/layout.ts"), load("/src/omr/sheetSvg.ts"),
    load("/tests/unit/omr/helpers/rng.ts"), load("/tests/unit/omr/helpers/synth.ts"), load("/src/omr/autoCapture.ts"), load("/src/camera.ts"),
    load("/src/omr/raster.ts"),
  ]);
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  const page = await browser.newPage();

  // Rasterize the actual artwork, including text and registration marks, before adding the learner's strokes.
  async function rasterize(svg, width, height) {
    const png = await page.evaluate(async ({ svg, width, height }) => {
      const image = new Image();
      image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
      await image.decode();
      const canvas = Object.assign(document.createElement("canvas"), { width, height });
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.fillStyle = "white";
      context.fillRect(0, 0, width, height);
      context.drawImage(image, 0, 0, width, height);
      const data = context.getImageData(0, 0, width, height).data;
      const luma = new Uint8Array(width * height);
      for (let i = 0; i < luma.length; i++) luma[i] = data[i * 4];
      const chunks = [];
      for (let i = 0; i < luma.length; i += 16_384) chunks.push(String.fromCharCode(...luma.subarray(i, i + 16_384)));
      return btoa(chunks.join(""));
    }, { svg, width: width * ppm, height: height * ppm });
    return Float32Array.from(Buffer.from(png, "base64"), value => 1 - value / 255);
  }

  function artwork(config, qr) {
    const svg = sheetSvg(config, {
      subject: "Earth Science", term: 2, test: "Term Exam", section: "Grade 11 · Orion",
      name: "Fictional Maple Learner 01", classNumber: 23, qrText: qr,
    });
    return qr ? withQr(svg, buildLayout(config).qrArea, qr) : svg;
  }

  const rows = [];
  const wrong = [];
  const previewTiming = process.env.EDNOVERA_PREVIEW_TIMING === "1";
  const previewSamples = [960, sheetPreviewSize].map(size => ({ size, elapsed: [], accepted: 0, halfAccepted: 0 }));

  function resizePreview(frame, size) {
    // The reader immediately converts to luminance. Box-average the fixture to each preview size before timing.
    const { g, w, h } = toGray(frame, size);
    const data = new Uint8ClampedArray(w * h * 4);
    for (let index = 0, pixel = 0; index < g.length; index++, pixel += 4) {
      data[pixel] = data[pixel + 1] = data[pixel + 2] = g[index];
      data[pixel + 3] = 255;
    }
    return { data, width: w, height: h };
  }

  let seed = 90320;
  let cleanFrame;
  let cleanHalfFrame;
  for (const version of [2, 3]) for (const kind of ["PERSONAL", "MASTER"]) for (const choices of [4, 5]) {
    const config = { version, items: sheetItemLimit(version, kind), kind, choices };
    const expected = { items: config.items, kind, choices };
    const variant = [version === 2 ? "quarter" : "half", kind.toLowerCase(), "A–" + LETTERS[choices - 1]].join(" ");
    const { width, height } = sheetGeometry(version);
    const ids = ["DEMOABC2", "DEMOABC3", "DEMOABC4", "DEMOABC5"];
    const classNumbers = ["007", "023", "102", "896"];
    const setId = 9007199254740991;
    const codes = ids.map(id => kind === "PERSONAL" ? "EDNSHT1." + setId + "." + id : undefined);
    const fields = await Promise.all(codes.map(qr => rasterize(artwork(config, qr), width, height)));

    for (const [condition, damage] of Object.entries(conditions)) {
      const row = { variant, condition, sheets: examples, refused: 0, correct: 0, review: 0,
        refusedItems: 0, idsCorrect: 0, idsReview: 0, wrongAnswers: 0, wrongIds: 0 };
      for (let example = 0; example < examples; example++) {
        const rng = makeRng(seed++);
        const truth = synth.randomTruth(rng, config, kind === "MASTER" ? classNumbers[example] : "");
        if (damage.partial) {
          truth.answers[0] = example % 2 ? [0, 1] : 0;
          truth.partial = { item: 1, choice: 0 };
        }
        if (damage.erasure) {
          truth.answers[0] = example % 2 ? 1 : null;
          truth.erasure = { item: 1, choice: 0 };
        }
        const paper = synth.renderPaper(truth, damage.fill, rng, ppm, fields[example].slice());
        const camera = example % 2 || version === 2 ? { w: 800, h: 1050 } : { w: 1050, h: 800 };
        const frame = synth.renderPhoto(paper, { ...camera, ...damage }, rng);
        if (condition === "clean" && example === 0 && kind === "PERSONAL" && choices === 4) {
          if (version === 2) cleanFrame = { frame, expected };
          else cleanHalfFrame = { frame, expected };
        }
        if (previewTiming) {
          // Alternate measurement order on the same images. The first few pairs warm up both paths.
          const sizes = example % 2 ? [...previewSamples].reverse() : previewSamples;
          for (const sample of sizes) {
            const resized = resizePreview(frame, sample.size);
            const time = performance.now();
            const check = precheck(resized, expected);
            sample.elapsed.push(performance.now() - time);
            if (check.ok) {
              sample.accepted++;
              if (version === 3) sample.halfAccepted++;
            }
            if (condition === "clean") assert.ok(check.ok, `Clean ${variant} must pass the ${sample.size}px preview`);
          }
        }
        const result = readSheet(frame, expected);
        if (!result.ok) {
          if (condition === "clean") console.log("Clean refusal", variant, example, result.reason);
          row.refused++;
          row.refusedItems += config.items;
          continue;
        }
        assert.equal(result.config.version, version);
        if (kind === "PERSONAL") {
          if (result.qr?.status !== "read") row.idsReview++;
          else if (result.qr.code === ids[example] && result.qr.setId === setId) row.idsCorrect++;
          else row.wrongIds++;
        } else if (result.classNumber?.confidence === "check" || result.classNumber?.number === null || !result.classNumber) {
          row.idsReview++;
        } else if (result.classNumber.number === Number(classNumbers[example])) row.idsCorrect++;
        else row.wrongIds++;

        for (let item = 0; item < config.items; item++) {
          const mark = truth.answers[item];
          const answer = Array.isArray(mark) ? "*" : mark === null ? "-" : LETTERS[mark];
          const actual = result.items[item];
          if (actual.confidence === "check") row.review++;
          else if (actual.answer === answer) row.correct++;
          else {
            row.wrongAnswers++;
            wrong.push({ variant, condition, example, item: item + 1, answer, actual });
          }
        }
      }
      if (condition === "clean") {
        assert.equal(row.refused, 0, variant + " must accept every clean scan");
        assert.equal(row.idsCorrect, examples, variant + " must identify each clean scan");
        assert.ok(row.correct >= config.items * examples * 0.95, variant + " clean sure-correct rate");
      }
      rows.push(row);
    }
  }

  const columns = ["Variant", "Condition", "Sure correct / items", "Review / items", "Refused / frames", "ID correct / frames", "ID review / frames", "Wrong answers", "Wrong IDs"];
  const rate = (part, total) => part + "/" + total + " (" + (100 * part / total).toFixed(1) + "%)";
  const heading = [
    "# V21.3-O1 synthetic scan rates", "",
    "Printed SVGs rasterized in Chromium, then photographed by the seeded synthetic camera. All identities are fictional.",
    "Rates use all attempted items and frames as denominators. A refusal has no answer or identity result.",
    "Each variant/condition uses four different answer patterns and learner identities at the proposed capacity.", "",
    "| " + columns.join(" | ") + " |", "| " + columns.map(() => "---").join(" | ") + " |",
  ];
  for (const row of rows) {
    const total = row.correct + row.review + row.wrongAnswers + row.refusedItems;
    heading.push("| " + [row.variant, row.condition, rate(row.correct, total), rate(row.review, total), rate(row.refused, row.sheets),
      rate(row.idsCorrect, row.sheets), rate(row.idsReview, row.sheets), row.wrongAnswers, row.wrongIds].join(" | ") + " |");
  }
  if (process.env.EDNOVERA_COMPACT_SCAN_REPORT) await writeFile(process.env.EDNOVERA_COMPACT_SCAN_REPORT, heading.join("\n") + "\n");
  const totals = {};
  for (const row of rows) for (const [key, value] of Object.entries(row)) {
    if (typeof value === "number") totals[key] = (totals[key] ?? 0) + value;
  }
  console.log(totals);
  if (previewTiming) {
    const round = value => Number(value.toFixed(2));
    const timing = previewSamples.map(({ size, elapsed, accepted, halfAccepted }) => {
      const ordered = elapsed.slice(8).sort((a, b) => a - b);
      return {
        size, frames: elapsed.length, measured: ordered.length, accepted, halfAccepted,
        medianMs: round(ordered[Math.floor(ordered.length * .5)]),
        p95Ms: round(ordered[Math.floor(ordered.length * .95)]),
        meanMs: round(ordered.reduce((total, value) => total + value, 0) / ordered.length),
      };
    });
    console.log("Preview precheck only (ms per frame):", JSON.stringify(timing));
  }
  const auto = createAutoCapture();
  function checkFrame({ frame, expected }, now) {
    const check = precheck(frame, expected, sheetPreviewSize);
    assert.ok(check.ok, "A clean frame is ready for a preview");
    return auto.update(check, frame.width, frame.height, now);
  }
  assert.equal(checkFrame(cleanFrame, 0).ready, false);
  assert.equal(checkFrame(cleanFrame, 250).ready, false);
  assert.equal(checkFrame(cleanFrame, 500).ready, true);
  assert.equal(checkFrame(cleanHalfFrame, 650).ready, false);
  assert.deepEqual(precheck(cleanFrame.frame, { ...cleanFrame.expected, items: 25 }).reason, "sheet-mismatch");

  // A teacher may scan different paper sizes issued for the same test, even during automatic capture.
  const mixed = { items: 26, kind: "PERSONAL", choices: 4 };
  for (const version of [1, 2, 3]) {
    const config = { ...mixed, version };
    const { width, height } = sheetGeometry(version);
    const qr = "EDNSHT1.7.DEMOABCD";
    const rng = makeRng(seed++);
    const truth = synth.randomTruth(rng, config);
    const ink = await rasterize(artwork(config, qr), width, height);
    const frame = synth.renderPhoto(synth.renderPaper(truth, "dark", rng, ppm, ink), { w: 1000, h: 1250 }, rng);
    const result = readSheet(frame, mixed);
    assert.ok(precheck(resizePreview(frame, sheetPreviewSize), mixed).ok, "Preview accepts physical version " + version);
    assert.ok(result.ok, "Same session accepts physical version " + version);
    assert.equal(result.config.version ?? 1, version);
    assert.equal(result.qr?.status, "read");
  }

  for (const version of [2, 3]) {
    const config = { version, kind: "MASTER", choices: 5, items: 20 };
    const { width, height } = sheetGeometry(version);
    const picture = artwork(config);
    const ink = await rasterize(picture, width, height);
    const fold = picture.slice(picture.indexOf(">") + 1, picture.lastIndexOf("</svg>"));
    const pageArtwork = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 210 297" font-family="Arial">' +
      (version === 2 ? [[10, 10.25], [107, 10.25], [10, 150.75], [107, 150.75]] : [[10, 10.25], [10, 150.75]])
        .map(([x, y]) => '<g transform="translate(' + x + ' ' + y + ')">' + fold + '</g>').join("") + '</svg>';
    const pageInk = await rasterize(pageArtwork, 210, 297);
    const rng = makeRng(seed++);
    const frame = synth.renderPhoto({ width: 210, height: 297, w: 210 * ppm, h: 297 * ppm, ppm, ink: pageInk },
      { w: 1100, h: 1450, rot: 5 }, rng);
    assert.equal(readSheet(frame, config).reason, "multiple-sheets", "Uncut A4 is refused for physical version " + version);
    const guard = sheetGeometry(version).timing[0];
    for (let y = Math.floor((guard.y - 2) * ppm); y < Math.ceil((guard.y + 2) * ppm); y++) {
      for (let x = Math.floor((guard.x - 2) * ppm); x < Math.ceil((guard.x + 2) * ppm); x++) ink[y * width * ppm + x] = 0;
    }
    const damaged = synth.renderPhoto({ width, height, w: width * ppm, h: height * ppm, ppm, ink }, { w: 1000, h: 1100 }, rng);
    assert.equal(readSheet(damaged, config).ok, false, "A stripped sync mark is rejected");
  }
  assert.equal(totals.wrongIds, 0, "There must be zero confidently wrong identities.");
  assert.deepEqual(wrong, [], "There must be zero confidently wrong answers.");
} finally {
  await browser?.close();
  await server.close();
}
