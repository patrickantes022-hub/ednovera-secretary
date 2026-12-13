// Synthetic paper and camera model adapted from the V19 trial. All learner data is fictional.
import QRCode from "qrcode";
import { STROKE, buildLayout, sheetGeometry } from "../../../../src/omr/layout";
import type { Bubble, SheetConfig } from "../../../../src/omr/layout";
import { applyH, invert3, solveHomography } from "../../../../src/omr/geometry";
import type { Pt } from "../../../../src/omr/geometry";
import type { Raster } from "../../../../src/omr/reader";
import { gauss, makeRng } from "./rng";

export type FillStyle = "dark" | "pencil" | "light";
export type Mark = number | null | [number, number];

export interface Truth {
  config: SheetConfig;
  answers: Mark[];
  classNumber: string;
  qr?: string;
  partial?: { item: number; choice: number };
  erasure?: { item: number; choice: number };
}

export function randomTruth(rng: () => number, config: SheetConfig, classNumber = ""): Truth {
  const answers: Mark[] = Array.from({ length: config.items }, () => Math.floor(rng() * config.choices));
  const indices = answers.map((_, i) => i);
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  const examples = Math.min(3, Math.floor(config.items / 3));
  for (const i of indices.slice(0, examples)) answers[i] = null;
  for (const i of indices.slice(examples, examples * 2)) {
    const first = Math.floor(rng() * config.choices);
    const second = (first + 1 + Math.floor(rng() * (config.choices - 1))) % config.choices;
    answers[i] = [first, second];
  }
  return { config, answers, classNumber };
}

export interface Paper {
  width: number;
  height: number;
  ink: Float32Array;
  w: number;
  h: number;
  ppm: number;
}

function disc(paper: Paper, cx: number, cy: number, r: number, density: (distance: number) => number) {
  const { ppm, ink, w, h } = paper;
  const x0 = Math.max(0, Math.floor((cx - r) * ppm)), x1 = Math.min(w, Math.ceil((cx + r) * ppm));
  const y0 = Math.max(0, Math.floor((cy - r) * ppm)), y1 = Math.min(h, Math.ceil((cy + r) * ppm));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const value = density(Math.hypot((x + 0.5) / ppm - cx, (y + 0.5) / ppm - cy));
      const index = y * w + x;
      ink[index] = Math.max(ink[index], value);
    }
  }
}

function rect(paper: Paper, x: number, y: number, width: number, height: number, value = 1) {
  const x0 = Math.max(0, Math.round(x * paper.ppm)), x1 = Math.min(paper.w, Math.round((x + width) * paper.ppm));
  const y0 = Math.max(0, Math.round(y * paper.ppm)), y1 = Math.min(paper.h, Math.round((y + height) * paper.ppm));
  for (let row = y0; row < y1; row++) {
    for (let col = x0; col < x1; col++) paper.ink[row * paper.w + col] = Math.max(paper.ink[row * paper.w + col], value);
  }
}

export function renderPaper(truth: Truth, style: FillStyle, rng: () => number, ppm = 6, printedInk?: Float32Array): Paper {
  const { width, height, corners, edges, timing } = sheetGeometry(truth.config.version);
  const w = Math.round(width * ppm), h = Math.round(height * ppm);
  const paper: Paper = { w, h, width, height, ppm, ink: printedInk ?? new Float32Array(w * h) };
  const layout = buildLayout(truth.config);
  const markers = [...corners, ...edges.flat(), ...timing.filter((_, i) => layout.timingBits[i])];
  if (!printedInk) {
    for (const mark of markers) rect(paper, mark.x - mark.size / 2, mark.y - mark.size / 2, mark.size, mark.size);
    // Simulate the nearby title, section, name line and item labels without relying on a host font.
    const quarter = truth.config.version === 2;
    const headerColumns = quarter ? (truth.config.kind === "MASTER" ? 18 : 10) : 24;
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < headerColumns - 3 * row; col++) {
        rect(paper, (quarter ? 16 : 20) + col * 3.5, quarter ? 12 + row * 5 : 23 + row * 9,
          1.2 + 1.2 * rng(), 2 + rng() * 1.3, 0.88);
      }
    }
  }
  if (layout.qrArea && truth.qr) {
    const { modules } = QRCode.create(truth.qr, { errorCorrectionLevel: "M" });
    const { x, y, size } = layout.qrArea;
    const pitch = size / (modules.size + 8);
    for (let row = 0; row < modules.size; row++) {
      for (let col = 0; col < modules.size; col++) {
        if (modules.get(row, col)) rect(paper, x + (col + 4) * pitch, y + (row + 4) * pitch, pitch, pitch);
      }
    }
  }

  const density = { dark: 0.93, pencil: 0.58, light: 0.22 }[style];
  function bubble({ x, y, r }: Bubble, filled: boolean) {
    if (!printedInk) {
      disc(paper, x, y, r + STROKE, d => Math.min(1, Math.max(0, 0.5 + (STROKE / 2 - Math.abs(d - r)) * ppm)));
    }
    if (filled) {
      const fillRadius = r * (0.82 + rng() * 0.19);
      const jx = (rng() - 0.5) * 0.56, jy = (rng() - 0.5) * 0.56;
      disc(paper, x + jx, y + jy, r + STROKE, d => {
        const edge = Math.min(1, Math.max(0, 0.5 + (fillRadius - d) * ppm));
        const coverage = style === "dark" || rng() < 0.92;
        return coverage ? density * edge * (0.77 + rng() * 0.23) : 0;
      });
    }
  }
  for (const column of layout.columns) {
    for (const group of column.items) {
      const mark = truth.answers[group.number - 1];
      const choices = Array.isArray(mark) ? mark : [mark];
      if (!printedInk) rect(paper, column.numberX - 2.0, group.bubbles[0].y - 1.1, 3.6, 2.2, 0.82);
      for (const option of group.bubbles) {
        const partial = truth.partial?.item === group.number && truth.partial.choice === option.choice;
        bubble(option, !partial && choices.includes(option.choice));
        if (partial) disc(paper, option.x - 0.65, option.y + 0.35, option.r * 0.53, () => 0.46);
        if (truth.erasure?.item === group.number && truth.erasure.choice === option.choice) {
          disc(paper, option.x + 0.2, option.y, option.r * 0.75, () => 0.17 + rng() * 0.06);
        }
      }
    }
  }
  for (const group of layout.classDigits) {
    const char = truth.classNumber[group.number - 1];
    for (const option of group.bubbles) bubble(option, char !== undefined && option.choice === Number(char));
  }
  return paper;
}

export interface Condition {
  w?: number; h?: number;
  /** degrees, clockwise */
  rot?: number;
  /** keystone: top edge shortened by this fraction of its width */
  keystone?: number;
  /** right edge shortened by this fraction of its height */
  tilt?: number;
  /** gaussian blur sigma in photo pixels */
  blur?: number;
  /** brightness multiplier */
  gain?: number;
  /** contrast squeeze: output range = [lo, hi] */
  range?: [number, number];
  noise?: number;
  /** lighting gradient strength across the photo 0..1 */
  gradient?: number;
  /** shadow band strength 0..1 */
  shadow?: number;
  hardShadow?: boolean;
  glare?: { x: number; y: number; radius: number };
  clutter?: boolean;
  fill?: FillStyle;
  /** sheet bent / curled: smooth non-projective distortion amplitude in mm */
  bend?: number;
  config?: SheetConfig;
  /** how much of the photo the sheet should fill (default 0.84) */
  fit?: number;
}

export function renderPhoto(paper: Paper, cond: Condition, rng: () => number): Raster {
  const w = cond.w ?? 760, h = cond.h ?? 1000;
  const { width, height } = paper;
  const rot = ((cond.rot ?? 0) * Math.PI) / 180;
  const cosr = Math.cos(rot), sinr = Math.sin(rot);
  const ks = cond.keystone ?? 0, tl = cond.tilt ?? 0;
  // sheet-centred corners with keystone/tilt, rotated
  const raw: Pt[] = [[-width / 2, -height / 2], [width / 2, -height / 2], [width / 2, height / 2], [-width / 2, height / 2]];
  const warped = raw.map(([x, y], i) => {
    let X = x, Y = y;
    if (i < 2) X *= 1 - ks;
    if (i === 1 || i === 2) Y *= 1 - tl;
    return [X * cosr - Y * sinr, X * sinr + Y * cosr] as Pt;
  });
  const xs = warped.map(p => p[0]), ys = warped.map(p => p[1]);
  const ex = Math.max(...xs) - Math.min(...xs), ey = Math.max(...ys) - Math.min(...ys);
  const s = (cond.fit ?? 0.84) * Math.min(w / ex, h / ey);
  const cx = w / 2 - ((Math.max(...xs) + Math.min(...xs)) / 2) * s + (rng() - 0.5) * 0.03 * w;
  const cy = h / 2 - ((Math.max(...ys) + Math.min(...ys)) / 2) * s + (rng() - 0.5) * 0.03 * h;
  const dst: Pt[] = warped.map(([x, y]) => [cx + x * s, cy + y * s] as Pt);
  const H = solveHomography([[0, 0], [width, 0], [width, height], [0, height]], dst)!;
  const Hi = invert3(H)!;

  const out = new Float32Array(w * h);
  const sub = w * h > 4_000_000 ? [0.5] : [0.25, 0.75];
  const deskBase = 92;
  const bend = cond.bend ?? 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let acc = 0;
    for (const sy of sub) for (const sx of sub) {
      let [mx, my] = applyH(Hi, x + sx, y + sy);
      if (bend) { const ox = bend * Math.sin((my / 215) * Math.PI * 2 + 0.7), oy = bend * 0.6 * Math.sin((mx / 160) * Math.PI * 2); mx += ox; my += oy; }
      if (mx < 0 || my < 0 || mx >= width || my >= height) { acc += deskBase + 10 * Math.sin(x * 0.01 + y * 0.013); continue; }
      if (cond.glare && Math.hypot(mx - cond.glare.x, my - cond.glare.y) < cond.glare.radius) {
        acc += 310;
        continue;
      }
      const fx = mx * paper.ppm - 0.5, fy = my * paper.ppm - 0.5;
      const x0 = Math.max(0, Math.min(paper.w - 2, Math.floor(fx))), y0 = Math.max(0, Math.min(paper.h - 2, Math.floor(fy)));
      const tx = Math.min(1, Math.max(0, fx - x0)), ty = Math.min(1, Math.max(0, fy - y0));
      const i = y0 * paper.w + x0;
      const ink = (paper.ink[i] * (1 - tx) + paper.ink[i + 1] * tx) * (1 - ty) + (paper.ink[i + paper.w] * (1 - tx) + paper.ink[i + paper.w + 1] * tx) * ty;
      acc += 245 * (1 - 0.95 * Math.min(1, ink));
    }
    out[y * w + x] = acc / (sub.length * sub.length);
  }

  if (cond.clutter) {
    const pen = (x0: number, y0: number, len: number, wid: number, ang: number) => {
      for (let t = 0; t < len; t++) for (let k = -wid / 2; k < wid / 2; k++) {
        const px = Math.round(x0 + t * Math.cos(ang) - k * Math.sin(ang)), py = Math.round(y0 + t * Math.sin(ang) + k * Math.cos(ang));
        if (px < 0 || py < 0 || px >= w || py >= h) continue;
        const [mx, my] = applyH(Hi, px, py);
        if (mx >= -4 && my >= -4 && mx <= width + 4 && my <= height + 4) continue; // desk only
        out[py * w + px] = 25;
      }
    };
    pen(20, 30, 230, 14, 0.2); pen(w - 40, h - 400, 300, 22, 1.9); pen(60, h - 90, 160, 30, -0.1);
  }

  const blur = cond.blur ?? 0;
  if (blur > 0.2) gaussianBlur(out, w, h, blur);

  const gain = cond.gain ?? 1, [lo, hi] = cond.range ?? [0, 255];
  const grad = cond.gradient ?? 0, sh = cond.shadow ?? 0, noise = cond.noise ?? 0;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = out[y * w + x];
    let light = gain * (1 + grad * ((x / w - 0.5) * 0.9 + (y / h - 0.5) * 0.5));
    if (sh > 0) {
      const d = (x / w + y / h - 0.9) * 6; // soft diagonal band from the lower-right corner
      light *= 1 - sh / (1 + Math.exp(-d));
    }
    if (cond.hardShadow) {
      const distance = x / w - 0.43 + (y / h - 0.5) * 0.28;
      const band = Math.min(1, Math.max(0, (distance + 0.002) / 0.004)) *
        Math.min(1, Math.max(0, (0.28 - distance) / 0.005));
      light *= 1 - 0.63 * band;
    }
    v = lo + (hi - lo) * Math.min(1, Math.max(0, (v * light) / 255));
    if (noise > 0) v += noise * gauss(rng);
    const i = (y * w + x) * 4;
    if (out[y * w + x] > 275) { rgba.fill(255, i, i + 4); continue; }
    rgba[i] = v; rgba[i + 1] = v * 0.97; rgba[i + 2] = v * 0.9; rgba[i + 3] = 255;
  }
  return { data: rgba, width: w, height: h };
}

function gaussianBlur(a: Float32Array, w: number, h: number, sigma: number): void {
  const r = Math.ceil(sigma * 3);
  const k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(a.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (let i = -r; i <= r; i++) s += a[y * w + Math.min(w - 1, Math.max(0, x + i))] * k[i + r];
    tmp[y * w + x] = s;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (let i = -r; i <= r; i++) s += tmp[Math.min(h - 1, Math.max(0, y + i)) * w + x] * k[i + r];
    a[y * w + x] = s;
  }
}


export function makeSheetPhoto(seed: number, cond: Condition & { classNumber?: string; qr?: string }) {
  const rng = makeRng(seed);
  const config = cond.config ?? { items: 50, choices: 4, kind: "MASTER" };
  const truth = randomTruth(rng, config, cond.classNumber);
  truth.qr = cond.qr;
  const paper = renderPaper(truth, cond.fill ?? "dark", rng);
  return { raster: renderPhoto(paper, cond, rng), truth };
}
