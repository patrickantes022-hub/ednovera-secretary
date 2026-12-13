import { sheetGeometry } from "./layout";
import type { SheetGeometry, SheetVersion } from "./layout";
import { applyH, solveHomography } from "./geometry";
import type { Mat3, Pt } from "./geometry";
import { sampleGray } from "./raster";
import type { GrayImage } from "./raster";

export type Projection = (x: number, y: number) => Pt;
export type Sampler = (x: number, y: number) => number;

const legacy = sheetGeometry();
const blend = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

export function sampler(image: GrayImage, project: Projection): Sampler {
  return (x, y) => {
    const [px, py] = project(x, y);
    return sampleGray(image.g, image.w, image.h, px, py);
  };
}

interface LocatedMark {
  t: number;
  sheet: Pt;
  image: Pt;
}

function locateEdgeMark(sample: Sampler, x: number, y: number, radius: number): Pt | null {
  const score = (cx: number, cy: number) => {
    const inside = (sample(cx, cy) + sample(cx - 1, cy - 1) + sample(cx + 1, cy - 1)
      + sample(cx - 1, cy + 1) + sample(cx + 1, cy + 1)) / 5;
    const outside = (sample(cx - 2.3, cy) + sample(cx + 2.3, cy) + sample(cx, cy - 2.3) + sample(cx, cy + 2.3)) / 4;
    return (outside - inside) / Math.max(40, outside);
  };

  let best: Pt = [x, y];
  let quality = score(x, y);
  function search(around: Pt, radius: number, step: number) {
    for (let dy = -radius; dy <= radius; dy += step) {
      for (let dx = -radius; dx <= radius; dx += step) {
        const candidate: Pt = [around[0] + dx, around[1] + dy];
        const response = score(candidate[0], candidate[1]);
        if (response > quality) {
          quality = response;
          best = candidate;
        }
      }
    }
  }
  search(best, radius, 0.75);
  search(best, 0.5, 0.25);
  return quality >= 0.48 ? best : null;
}

function followSide(points: Array<{ t: number; delta: Pt }>, t: number): Pt {
  if (t <= 0) return points[0].delta;
  if (t >= 1) return points[points.length - 1].delta;
  const right = points.findIndex(point => point.t >= t);
  const a = points[right - 1];
  const b = points[right];
  return blend(a.delta, b.delta, (t - a.t) / (b.t - a.t));
}

export function cornerHomography(corners: Pt[], geometry = legacy): Mat3 | null {
  return solveHomography(geometry.corners.map(mark => [mark.x, mark.y]), corners);
}

export function refineProjection(image: GrayImage, corners: Pt[], initial: Mat3, version: SheetVersion = 1): Projection | null {
  const { corners: marksAtCorners, edges: marksAtEdges, edgeFractions } = sheetGeometry(version);
  const cornerPoints: Pt[] = marksAtCorners.map(mark => [mark.x, mark.y]);
  const width = marksAtCorners[1].x - marksAtCorners[0].x;
  const height = marksAtCorners[2].y - marksAtCorners[1].y;
  const radius = version === 1 ? 4.5 : 2.25;
  const initialProject: Projection = (x, y) => applyH(initial, x, y);
  const sample = sampler(image, initialProject);
  const edges = marksAtEdges.map((marks, side) => {
    const found: LocatedMark[] = [];
    for (const [index, mark] of marks.entries()) {
      const located = locateEdgeMark(sample, mark.x, mark.y, radius);
      if (located) {
        found.push({ t: edgeFractions[index], sheet: [mark.x, mark.y], image: initialProject(...located) });
      }
    }
    const next = (side + 1) % 4;
    return [
      { t: 0, sheet: cornerPoints[side], image: corners[side] },
      ...found,
      { t: 1, sheet: cornerPoints[next], image: corners[next] },
    ];
  });
  if (edges.some(edge => edge.length < 6)) return null;

  const marks = edges.flatMap(edge => edge.slice(0, -1));
  const fitted = solveHomography(marks.map(mark => mark.sheet), marks.map(mark => mark.image));
  if (!fitted) return null;

  // Residuals along the four edges correct the non-projective part of a mild bend.
  const residuals = edges.map(edge => edge.map(mark => {
    const [x, y] = applyH(fitted, ...mark.sheet);
    return { t: mark.t, delta: [mark.image[0] - x, mark.image[1] - y] as Pt };
  }));
  // A large jump between neighbours indicates a mark was obscured or picked from the wrong feature.
  const scale = Math.hypot(corners[1][0] - corners[0][0], corners[1][1] - corners[0][1]) / width;
  if (residuals.some(side => side.some(({ delta }, i) => {
    if (!i) return false;
    const previous = side[i - 1].delta;
    return Math.hypot(delta[0] - previous[0], delta[1] - previous[1]) > 4.3 * scale;
  }))) return null;

  const delta = (side: number, t: number) => followSide(residuals[side], t);
  return (x, y) => {
    const u = (x - marksAtCorners[0].x) / width;
    const v = (y - marksAtCorners[0].y) / height;
    const xy = applyH(fitted, x, y);
    const horizontal = blend(delta(0, u), delta(2, 1 - u), v);
    const vertical = blend(delta(3, 1 - v), delta(1, v), u);
    // Both blends contain the corner offsets. Subtract their bilinear contribution once.
    const cornersOnly = blend(blend(delta(0, 0), delta(0, 1), u), blend(delta(2, 1), delta(2, 0), u), v);
    return [xy[0] + horizontal[0] + vertical[0] - cornersOnly[0], xy[1] + horizontal[1] + vertical[1] - cornersOnly[1]];
  };
}

export function cornerQuality(sample: Sampler, { corners }: SheetGeometry = legacy): { contrast: number; sharpness: number } {
  let contrast = Infinity, sharpness = 0;
  for (const mark of corners) {
    const half = mark.size / 2;
    const at = (r: number) => (sample(mark.x - r, mark.y) + sample(mark.x + r, mark.y)
      + sample(mark.x, mark.y - r) + sample(mark.x, mark.y + r)) / 4;
    const span = at(half + 2) - at(half - 2);
    contrast = Math.min(contrast, span);
    sharpness += (at(half + 0.7) - at(half - 0.7)) / Math.max(1, span);
  }
  return { contrast, sharpness: sharpness / corners.length };
}

export function hasHardShadow(sample: Sampler, geometry = legacy): boolean {
  // Estimate paper brightness over a coarse grid using a bright local percentile, avoiding printed ink.
  const isLegacy = geometry === legacy;
  const columns = isLegacy ? 20 : Math.floor((geometry.width - 28) / 6) + 1;
  const rows = isLegacy ? 28 : 13;
  const paper = Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, col) => {
    const x = isLegacy ? 20 + col * 8 : 14 + col * (geometry.width - 28) / (columns - 1);
    // The compact header can contain a dark printed QR. Use the answer area for the light estimate.
    const y = isLegacy ? 69 + row * 6.7 : 54 + row * (geometry.height - 78) / (rows - 1);
    const window: number[] = [];
    for (const dy of [-2.1, 0, 2.1]) for (const dx of [-2.4, 0, 2.4]) window.push(sample(x + dx, y + dy));
    return window.sort((a, b) => a - b)[7];
  }));
  const abrupt = (a: number, b: number) => Math.abs(a - b) > 28 && Math.min(a, b) < 0.72 * Math.max(a, b);
  let edges = 0;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      const value = paper[row][col];
      if (col + 1 < columns && abrupt(value, paper[row][col + 1])) edges++;
      if (row + 1 < rows && abrupt(value, paper[row + 1][col])) edges++;
    }
  }
  return edges >= 5;
}

export function inkLevel(sample: Sampler, geometry = legacy): number {
  return Math.min(...geometry.corners.map(mark => sample(mark.x, mark.y)));
}

export function minimumPixelsPerMm(project: Projection, geometry = legacy): number {
  return Math.min(...geometry.corners.map(({ x, y }) => {
    const center = project(x, y);
    const side = project(x + 1, y);
    const down = project(x, y + 1);
    return Math.min(Math.hypot(side[0] - center[0], side[1] - center[1]), Math.hypot(down[0] - center[0], down[1] - center[1]));
  }));
}

export function perspectiveRatio(project: Projection, geometry = legacy): number {
  const scales = geometry.corners.map(({ x, y }) => {
    const [cx, cy] = project(x, y);
    const [hx, hy] = project(x + 1, y);
    const [vx, vy] = project(x, y + 1);
    return Math.abs((hx - cx) * (vy - cy) - (hy - cy) * (vx - cx));
  });
  return Math.max(...scales) / Math.max(0.001, Math.min(...scales));
}
