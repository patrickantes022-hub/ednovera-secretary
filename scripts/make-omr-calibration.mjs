// Generates print-only, fictional samples from the same artwork the phone reads.
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const destination = resolve(process.argv[2] ?? "calibration");
const server = await createServer({ root, configFile: false, appType: "custom", logLevel: "error",
  server: { middlewareMode: true, ws: false, watch: null } });
let browser;
try {
  const [{ buildLayout, sheetGeometry, LETTERS }, { sheetSvg }] = await Promise.all([
    server.ssrLoadModule("/src/omr/layout.ts"), server.ssrLoadModule("/src/omr/sheetSvg.ts"),
  ]);
  const circle = (b, color, fraction = 0.83) => `<circle cx="${b.x}" cy="${b.y}" r="${b.r * fraction}" fill="${color}"/>`;
  const shapes = {
    solid: b => circle(b, "#141414"),
    grey30: b => circle(b, "#b3b3b3"),
    grey50: b => circle(b, "#808080"),
    half: b => `<path d="M${b.x},${b.y - b.r * .82} a${b.r * .82},${b.r * .82} 0 0 0 0,${b.r * 1.64}z" fill="#343434"/>`,
    dot: b => circle(b, "#171717", 0.19),
    tick: b => `<path d="M${b.x - 1.05},${b.y}l.74,.73 1.4,-1.65" fill="none" stroke="#191919" stroke-width=".23"/>`,
    cross: b => `<path d="M${b.x - .98},${b.y - .98}l1.96,1.96m0,-1.96l-1.96,1.96" stroke="#202020" stroke-width=".21"/>`,
    smudge: b => `<ellipse cx="${b.x + .24}" cy="${b.y - .12}" rx="${b.r * .59}" ry="${b.r * .38}" fill="#cccccc"/>`,
    pencil: b => circle(b, "#5d5d5d"),
  };
  const hatch = (b, ink) => {
    const radius = b.r * 0.84;
    const lines = Array.from({ length: 7 }, (_, index) => {
      const offset = (index - 3) * radius * .27;
      const length = Math.sqrt(radius ** 2 - offset ** 2);
      return `M${offset},${-length}v${2 * length}`;
    });
    return `<path d="${lines.join(" ")}" transform="translate(${b.x},${b.y}) rotate(18)" stroke="${ink}" stroke-width="${b.r * .16}" stroke-linecap="round"/>`;
  };
  const pattern = [
    ["A", "solid"], ["?B", "grey30"], ["C", "grey50"], ["?D", "half"],
    ["?A", "dot"], ["?B", "tick"], ["?C", "cross"], ["?D", "smudge"],
    ["AB", "solid"], ["-", "solid"], ["C", "black"], ["D", "blue"],
    ["A", "purple"], ["B", "red"], ["C", "faint-erasure"], ["?D", "near-erasure"],
  ];
  const inks = { black: "#121212", blue: "#364ed1", purple: "#994e94", red: "#d83939" };
  const pages = [];
  const key = [];
  for (const [name, version, items] of [["Quarter page", 2, 24], ["Half page", 3, 50], ["Full page", 1, 60]]) {
    const config = { version, items, choices: 4, kind: "MASTER" };
    const layout = buildLayout(config);
    const geometry = sheetGeometry(version);
    const layers = layout.classDigits.map((group, i) => shapes.solid(group.bubbles[i === 2 ? 1 : 0]));
    const expected = [];
    for (const group of layout.columns.flatMap(column => column.items)) {
      const [answer, style] = pattern[group.number - 1] ?? [LETTERS[(group.number - 1) % 4], "pencil"];
      expected.push(answer);
      for (const letter of answer.replace(/[^A-D]/g, "")) {
        const index = LETTERS.indexOf(letter);
        const bubble = group.bubbles[index];
        if (Object.hasOwn(inks, style)) layers.push(hatch(bubble, inks[style]));
        else if (style === "faint-erasure" || style === "near-erasure") {
          layers.push(shapes.pencil(bubble), shapes[style === "faint-erasure" ? "smudge" : "grey30"](group.bubbles[(index + 1) % 4]));
        } else layers.push(shapes[style](bubble));
      }
    }
    const artwork = sheetSvg(config, { subject: "Ednovera scan calibration", term: 1, test: "Fictional master sheet" });
    key.push({ name, config, classNumber: 1, answers: expected });
    const answerLines = Array.from({ length: Math.ceil(items / 20) }, (_, i) => expected.slice(i * 20, (i + 1) * 20)
      .map((answer, j) => `${i * 20 + j + 1} ${answer}`).join("  ·  "));
    pages.push(`<section><div class="target" style="width:${geometry.width}mm;height:${geometry.height}mm">${artwork.replace("</svg>", `${layers.join("")}</svg>`)}</div>
      <footer><strong>${name} · Answer list · Class number 001</strong><br>${answerLines.join("<br>")}<br>
      ? = check this bubble · AB = double mark · - = blank. Print A4 at actual size.</footer></section>`);
  }

  await mkdir(destination, { recursive: true });
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><meta charset="utf-8"><style>
    @page { size: A4; margin: 0; }
    * { box-sizing: border-box; } body { margin: 0; color: #171717; print-color-adjust: exact; }
    section { width: 210mm; height: 297mm; position: relative; break-after: page; padding-top: 7mm; }
    section:last-child { break-after: auto; }
    .target { margin: auto; } .target svg { width: 100%; height: 100%; display: block; }
    footer { position: absolute; bottom: 4mm; left: 10mm; right: 10mm; font: 7.1pt/1.17 Arial, sans-serif; }
  </style>${pages.join("")}`);
  await page.pdf({ path: join(destination, "Ednovera O7 scan calibration.pdf"), preferCSSPageSize: true, printBackground: true });
  await writeFile(join(destination, "calibration-key.json"), `${JSON.stringify(key, null, 2)}\n`);
} finally {
  await browser?.close();
  await server.close();
}
