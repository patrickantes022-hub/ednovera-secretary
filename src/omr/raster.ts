import { sheetGeometry } from "./layout";
import type { SheetVersion } from "./layout";
import { applyH, solveHomography } from "./geometry";
import type { Pt } from "./geometry";

export interface Raster {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

/** Access to the original pixels when a photo is too large to read into one canvas. */
export interface OriginalPhotoPixels {
  width: number;
  height: number;
  darkestChannel(x: number, y: number): number;
  copyPixel(x: number, y: number, target: Uint8ClampedArray, offset: number): void;
}

export interface GrayImage {
  g: Uint8ClampedArray;
  w: number;
  h: number;
  scaleX: number;
  scaleY: number;
}

export const sheetReadSize = 1600;

export function toGray(img: Raster, maxDim: number): GrayImage {
  const { width: sw, height: sh, data } = img;
  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const g = new Uint8ClampedArray(w * h);
  if (scale === 1) {
    for (let i = 0, p = 0; i < w * h; i++, p += 4) g[i] = (data[p] * 299 + data[p + 1] * 587 + data[p + 2] * 114) / 1000;
    return { g, w, h, scaleX: w / sw, scaleY: h / sh };
  }
  // box average
  const xs = new Int32Array(w + 1);
  for (let x = 0; x <= w; x++) xs[x] = Math.min(sw, Math.round(x / scale));
  for (let y = 0; y < h; y++) {
    const y0 = Math.min(sh - 1, Math.round(y / scale));
    const y1 = Math.max(y0 + 1, Math.min(sh, Math.round((y + 1) / scale)));
    for (let x = 0; x < w; x++) {
      const x0 = xs[x], x1 = Math.max(x0 + 1, xs[x + 1]);
      let s = 0, c = 0;
      for (let yy = y0; yy < y1; yy++) {
        let p = (yy * sw + x0) * 4;
        for (let xx = x0; xx < x1; xx++, p += 4) { s += data[p] * 299 + data[p + 1] * 587 + data[p + 2] * 114; c++; }
      }
      g[y * w + x] = s / (c * 1000);
    }
  }
  return { g, w, h, scaleX: w / sw, scaleY: h / sh };
}

export function sampleGray(g: Uint8ClampedArray, w: number, h: number, x: number, y: number): number {
  // bilinear, pixel centres at +0.5
  let fx = x - 0.5, fy = y - 0.5;
  if (fx < 0) fx = 0; else if (fx > w - 1.001) fx = w - 1.001;
  if (fy < 0) fy = 0; else if (fy > h - 1.001) fy = h - 1.001;
  const x0 = fx | 0, y0 = fy | 0;
  const tx = fx - x0, ty = fy - y0;
  const i = y0 * w + x0;
  return (g[i] * (1 - tx) + g[i + 1] * tx) * (1 - ty) + (g[i + w] * (1 - tx) + g[i + w + 1] * tx) * ty;
}

/** The darkest channel preserves colored strokes that are weak in luminance. Sample at camera resolution. */
export function sampleInk(raster: Raster | OriginalPhotoPixels, x: number, y: number): number {
  const { width, height } = raster;
  const px = Math.max(0, Math.min(width - 1.001, x - 0.5));
  const py = Math.max(0, Math.min(height - 1.001, y - 0.5));
  const left = Math.floor(px), top = Math.floor(py);
  const darkest = "data" in raster ? (col: number, row: number) => {
    const i = 4 * (row * width + col);
    return Math.min(raster.data[i], raster.data[i + 1], raster.data[i + 2]);
  } : raster.darkestChannel;
  const mix = (a: number, b: number, t: number) => a + (b - a) * t;
  return mix(mix(darkest(left, top), darkest(left + 1, top), px - left),
    mix(darkest(left, top + 1), darkest(left + 1, top + 1), px - left), py - top);
}

// ---------- marker finding ----------
interface Blob { area: number; minX: number; maxX: number; minY: number; maxY: number; cx: number; cy: number; bw: number; bh: number }

function findBlobs(g: Uint8ClampedArray, w: number, h: number): Blob[] {
  const integral = new Uint32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += g[y * w + x];
      integral[(y + 1) * (w + 1) + x + 1] = integral[y * (w + 1) + x + 1] + row;
    }
  }
  const r = Math.max(12, Math.round(0.05 * Math.max(w, h)));
  const dark = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const sum = integral[y1 * (w + 1) + x1] - integral[y0 * (w + 1) + x1] - integral[y1 * (w + 1) + x0] + integral[y0 * (w + 1) + x0];
      const mean = sum / ((x1 - x0) * (y1 - y0));
      if (g[y * w + x] < mean * 0.8 - 1) dark[y * w + x] = 1;
    }
  }
  const stack = new Int32Array(w * h);
  const visited = new Int32Array(w * h);
  const blobs: Blob[] = [];
  const minSide = Math.max(5, 0.004 * Math.max(w, h));
  const maxSide = 0.16 * Math.max(w, h);
  for (let start = 0; start < w * h; start++) {
    if (dark[start] !== 1) continue;
    let sp = 0;
    stack[sp++] = start;
    dark[start] = 2;
    let area = 0, minX = w, maxX = 0, minY = h, maxY = 0, sx = 0, sy = 0;
    while (sp > 0) {
      const p = stack[--sp];
      const y = (p / w) | 0, x = p - y * w;
      visited[area] = p;
      area++; sx += x; sy += y;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0 && dark[p - 1] === 1) { dark[p - 1] = 2; stack[sp++] = p - 1; }
      if (x < w - 1 && dark[p + 1] === 1) { dark[p + 1] = 2; stack[sp++] = p + 1; }
      if (y > 0 && dark[p - w] === 1) { dark[p - w] = 2; stack[sp++] = p - w; }
      if (y < h - 1 && dark[p + w] === 1) { dark[p + w] = 2; stack[sp++] = p + w; }
    }
    const bw = maxX - minX + 1, bh = maxY - minY + 1;
    if (bw < minSide || bh < minSide || bw > maxSide || bh > maxSide) continue;
    if (minX === 0 || minY === 0 || maxX === w - 1 || maxY === h - 1) continue;
    const aspect = bw / bh;
    if (aspect < 0.55 || aspect > 1.8) continue;
    if (area / (bw * bh) < 0.45) continue;
    // a solid square reaches ~1.25x the equal-area circle radius at its corners; a round filled bubble does not
    const mx = sx / area, my = sy / area;
    let dmax2 = 0;
    for (let q = 0; q < area; q++) {
      const py = (visited[q] / w) | 0, px = visited[q] - py * w;
      const d2 = (px - mx) * (px - mx) + (py - my) * (py - my);
      if (d2 > dmax2) dmax2 = d2;
    }
    if (Math.sqrt(dmax2) / Math.sqrt(area / Math.PI) < 1.1) continue;
    blobs.push({ area, minX, maxX, minY, maxY, cx: mx + 0.5, cy: my + 0.5, bw, bh });
  }
  return blobs;
}

function cross(o: Pt, a: Pt, b: Pt): number { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
function dist(a: Pt, b: Pt): number { return Math.hypot(a[0] - b[0], a[1] - b[1]); }

/** Choose 4 blobs that look like the printed markers; returns them in TL, TR, BR, BL order.
 *  Orientation comes from the marker sizes: the TL square is 12 mm, the others 9 mm, so for each of the
 *  4 possible rotations we predict the 4 blob areas through the homography and keep the best match.
 *  This keeps working under strong perspective, where the big square can look smaller than the others. */
function rankMarkers(blobs: Blob[], w: number, h: number, version: SheetVersion, limit: number): Pt[][] {
  const cand = [...blobs].sort((a, b) => b.area - a.area).slice(0, 16);
  const ranked: { score: number; points: Pt[] }[] = [];
  const n = cand.length;
  const { corners } = sheetGeometry(version);
  const srcPts = corners.map(m => [m.x, m.y] as Pt);
  const width = corners[1].x - corners[0].x;
  const aspectRatio = width / (corners[2].y - corners[1].y);
  const minAspect = version === 1 ? 0.4 : aspectRatio * 0.64;
  const maxAspect = version === 1 ? 1.1 : aspectRatio * 1.52;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) for (let k = j + 1; k < n; k++) for (let l = k + 1; l < n; l++) {
    const q = [cand[i], cand[j], cand[k], cand[l]];
    const cxm = (q[0].cx + q[1].cx + q[2].cx + q[3].cx) / 4;
    const cym = (q[0].cy + q[1].cy + q[2].cy + q[3].cy) / 4;
    const ang = (b: Blob) => Math.atan2(b.cy - cym, b.cx - cxm);
    const cw = [...q].sort((a, b) => ang(a) - ang(b));
    const pts: Pt[] = cw.map(b => [b.cx, b.cy]);
    const c = [cross(pts[0], pts[1], pts[2]), cross(pts[1], pts[2], pts[3]), cross(pts[2], pts[3], pts[0]), cross(pts[3], pts[0], pts[1])];
    if (!(c.every(v => v > 0) || c.every(v => v < 0))) continue;
    const area = Math.abs(cross(pts[0], pts[1], pts[2]) + cross(pts[0], pts[2], pts[3])) / 2;
    if (area < 0.018 * w * h) continue;
    const maxA = Math.max(...q.map(b => b.area)), minA = Math.min(...q.map(b => b.area));
    if (maxA / minA > 5) continue;
    for (let rot = 0; rot < 4; rot++) {
      const order = [0, 1, 2, 3].map(t => cw[(t + rot) % 4]);
      const op: Pt[] = order.map(b => [b.cx, b.cy]);
      const top = dist(op[0], op[1]), right = dist(op[1], op[2]), bottom = dist(op[2], op[3]), left = dist(op[3], op[0]);
      if (Math.max(top, bottom) / Math.min(top, bottom) > 2 || Math.max(left, right) / Math.min(left, right) > 2) continue;
      const aspect = (top + bottom) / (left + right);
      if (aspect < minAspect || aspect > maxAspect) continue;
      const H = solveHomography(srcPts, op);
      if (!H) continue;
      const logs: number[] = [];
      for (let m = 0; m < 4; m++) {
        const mk = corners[m];
        const p0 = applyH(H, mk.x, mk.y), px = applyH(H, mk.x + 1, mk.y), py = applyH(H, mk.x, mk.y + 1);
        const det = Math.abs((px[0] - p0[0]) * (py[1] - p0[1]) - (px[1] - p0[1]) * (py[0] - p0[0]));
        logs.push(Math.log(order[m].area / (mk.size * mk.size * det)));
      }
      const mean = logs.reduce((s, v) => s + v, 0) / 4;
      const cost = logs.reduce((s, v) => s + (v - mean) * (v - mean), 0) / 4;
      if (cost > 0.12) continue;
      // Compare a small corner mark with its expected fraction of the projected width.
      const side = Math.sqrt(order[1].area);
      const expect = ((top + bottom) / 2) * (9 / width);
      if (side < 0.45 * expect || side > 2.2 * expect) continue;
      const score = area / (1 + 10 * cost);
      if (limit === 1) {
        if (!ranked[0] || score > ranked[0].score) ranked[0] = { score, points: op };
      } else {
        ranked.push({ score, points: op });
      }
    }
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, limit).map(candidate => candidate.points);
}

export function markerFinder({ g, w, h }: GrayImage) {
  const blobs = findBlobs(g, w, h);
  return (version: SheetVersion, limit = 1) => rankMarkers(blobs, w, h, version, limit);
}
