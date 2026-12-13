import type { PrecheckResult } from "./reader";
import type { Pt } from "./geometry";
import type { SheetConfig } from "./layout";

export const steadyTimeMs = 400;
const movement = 0.025;

export function changedSheetSignature(before: readonly number[], after: readonly number[]) {
  if (before.length !== after.length) return true;
  let darker = 0, lighter = 0;
  for (let i = 0; i < before.length; i++) {
    const difference = before[i] - after[i];
    if (difference > 57) darker++;
    if (difference < -57) lighter++;
  }
  const minimum = before.length > 30 ? 3 : 1;
  return darker >= minimum && lighter >= minimum;
}

export interface CaptureState {
  steadyForMs: number;
  ready: boolean;
  moved: boolean;
}

export function createAutoCapture() {
  let baseline: Pt[] | undefined;
  let configuration: SheetConfig | undefined;
  let since = 0, frames = 0;
  let previous: number | undefined;
  const intervals: number[] = [];

  function reset() {
    baseline = undefined;
    configuration = undefined;
    frames = 0;
  }

  return {
    reset,
    /** Use the frame timestamp, so time spent in the worker cannot make a still frame count twice. */
    update(check: PrecheckResult, width: number, height: number, now: number): CaptureState {
      if (previous !== undefined) {
        const gap = now - previous;
        const ordered = [...intervals].sort((a, b) => a - b);
        const middle = Math.floor(ordered.length / 2);
        const median = ordered.length ? (ordered[middle] + ordered[Math.floor((ordered.length - 1) / 2)]) / 2 : 0;
        if (gap < 0 || gap > Math.max(1_000, 3 * median)) {
          reset();
          intervals.length = 0;
        } else if (gap === 0) {
          return { steadyForMs: frames ? now - since : 0, ready: false, moved: false };
        } else {
          intervals.push(gap);
          if (intervals.length > 7) intervals.shift();
        }
      }
      previous = now;
      if (!check.ok) {
        reset();
        return { steadyForMs: 0, ready: false, moved: false };
      }

      const points: Pt[] = check.corners.map(([x, y]) => [x / width, y / height]);
      const anchor = baseline;
      const moved = !!anchor && points.some(([x, y], i) => Math.hypot(x - anchor[i][0], y - anchor[i][1]) > movement);
      const changed = configuration?.items !== check.config.items || configuration.choices !== check.config.choices
        || configuration.kind !== check.config.kind || configuration.version !== check.config.version;
      if (!anchor || moved || changed) {
        baseline = points;
        configuration = check.config;
        since = now;
        frames = 0;
      }
      frames++;
      const steadyForMs = now - since;
      return { steadyForMs, ready: frames >= 2 && steadyForMs >= steadyTimeMs, moved };
    },
  };
}
