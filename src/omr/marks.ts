import type { Sampler } from "./alignment";
import { LETTERS, type Bubble } from "./layout";
import type { DigitResult, ItemResult } from "./reader";

const directions = Array.from({ length: 16 }, (_, index) => {
  const angle = (index + 0.5) * Math.PI / 8;
  return [Math.cos(angle), Math.sin(angle)] as const;
});
const inside: { x: number; y: number; quadrant: number; core: boolean }[] = [];
for (let row = -5; row < 5; row++) {
  for (let col = -5; col < 5; col++) {
    const x = (col + 0.5) * 0.15, y = (row + 0.5) * 0.15;
    const radius = Math.hypot(x, y);
    if (radius <= 0.72) inside.push({ x, y, quadrant: Number(x > 0) + 2 * Number(y > 0), core: radius <= 0.46 });
  }
}

interface BubbleReading {
  energy: number;
  strong: number;
  dense: number;
  spread: number;
  quarter: number;
  paper: number;
  outline: number;
  core: number;
}

function readBubble(sample: Sampler, black: number, bubble: Bubble): BubbleReading {
  const at = (x: number, y: number) => sample(bubble.x + bubble.r * x, bubble.y + bubble.r * y);
  const ring = directions.map(([x, y]) => at(1.33 * x, 1.33 * y)).sort((a, b) => a - b);
  const paper = (ring[10] + ring[11] + ring[12]) / 3;
  const contrast = Math.max(38, paper - black);
  let sum = 0, strong = 0, dense = 0, covered = 0, core = 0, coreCount = 0;
  const quadrants = [0, 0, 0, 0];
  for (const point of inside) {
    const darkness = Math.max(0, (paper - at(point.x, point.y)) / contrast);
    sum += darkness;
    if (point.core) { core += darkness; coreCount++; }
    if (darkness >= 0.14) covered++;
    if (darkness >= 0.44) dense++;
    if (darkness >= 0.27) {
      strong++;
      quadrants[point.quadrant]++;
    }
  }
  const rim = directions.map(([x, y]) => Math.min(at(0.85 * x, 0.85 * y), at(x, y), at(1.12 * x, 1.12 * y)))
    .sort((a, b) => a - b);
  return { energy: sum / inside.length, strong: strong / inside.length, dense: dense / inside.length, spread: covered / inside.length,
    quarter: Math.min(...quadrants) * 4 / inside.length, paper, outline: (paper - rim[5]) / contrast, core: core / coreCount };
}

export function readMarks(sample: Sampler, black: number, bubbles: Bubble[]) {
  const readings = bubbles.map(bubble => readBubble(sample, black, bubble));
  // Use neighbouring bubbles as a paper/noise reference. Cap it so a row of marks cannot become blank.
  const floor = Math.min(0.045, Math.min(...readings.map(mark => mark.energy)));
  const best = Math.max(...readings.map(mark => mark.energy - floor));
  return readings.map(mark => {
    const energy = mark.energy - floor;
    const solid = energy >= 0.33 && mark.spread >= 0.82 && mark.strong >= 0.66;
    const hatched = energy >= 0.158 && mark.strong >= 0.24 && mark.dense >= 0.10 && mark.quarter >= 0.10;
    const filled = solid || (hatched && energy >= 0.43 * best);
    const trace = mark.core - floor >= 0.046 || (energy >= 0.061 && mark.quarter >= 0.052);
    return { ...mark, energy, filled, trace };
  });
}

type Mark = ReturnType<typeof readMarks>[number];

export function inspectAnswers(marks: Mark[]): ItemResult {
  const found = marks.flatMap((mark, index) => mark.filled ? [index] : []);
  const answer = found.length > 1 ? "*" : found.length === 1 ? LETTERS[found[0]] : "-";
  const clear = found.length === 1 ? marks[found[0]].energy : 0;
  // A faint erasure can be ignored beside a clear selection. Comparable, partial, and isolated marks need a review.
  const uncertain = marks.some(mark => !mark.filled && mark.trace && (!clear || mark.energy >= clear * 0.27));
  return { answer, confidence: uncertain ? "check" : "sure" };
}

export function inspectDigit(marks: Mark[]): DigitResult {
  const filled = marks.flatMap((mark, index) => mark.filled ? [index] : []);
  if (!marks.some(mark => mark.trace || mark.filled)) return { digit: null, confidence: "sure" };
  if (filled.length > 1) return { digit: null, confidence: "check", issue: "double" };
  if (filled.length === 1 && !marks.some(mark => !mark.filled && mark.trace && mark.energy >= marks[filled[0]].energy * 0.27)) {
    return { digit: filled[0], confidence: "sure" };
  }
  return { digit: null, confidence: "check", issue: "unclear" };
}
