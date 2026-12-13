import { describe, expect, it } from "vitest";
import { createAutoCapture } from "../../../src/omr/autoCapture";
import type { PrecheckPass } from "../../../src/omr/reader";

const width = 800;
const height = 600;
const sheet: PrecheckPass = {
  ok: true,
  config: { version: 3, items: 50, choices: 4, kind: "PERSONAL" },
  corners: [[93, 58], [702, 62], [696, 548], [97, 542]],
};

function jitter(index: number): PrecheckPass {
  return {
    ...sheet,
    corners: sheet.corners.map(([x, y], corner) => [
      x + 5 * Math.sin(index * 1.7 + corner / 4),
      y + 4 * Math.cos(index * 1.2 - corner / 2),
    ]),
  };
}

describe("automatic capture", () => {
  it.each([[150, 450], [250, 500], [400, 400], [600, 600]])(
    "captures in %i ms-spaced frames with hand jitter, ready at %i ms",
    (frameInterval, expectedReadyAt) => {
      const auto = createAutoCapture();
      let readyAt: number | undefined;
      for (let now = 0, i = 0; now < 1_000; now += frameInterval, i++) {
        const state = auto.update(jitter(i), width, height, now);
        expect(state.moved).toBe(false);
        if (state.ready) {
          readyAt = now;
          break;
        }
      }
      expect(readyAt).toBe(expectedReadyAt);
    },
  );

  it("uses the recent median for gaps and resets after a long stall", () => {
    const auto = createAutoCapture();
    auto.update(sheet, width, height, 0);
    expect(auto.update(sheet, width, height, 600).ready).toBe(true);
    expect(auto.update(sheet, width, height, 1_200).ready).toBe(true);
    expect(auto.update(sheet, width, height, 2_400).ready).toBe(true);
    expect(auto.update(sheet, width, height, 4_600)).toEqual({ steadyForMs: 0, ready: false, moved: false });
    expect(auto.update(sheet, width, height, 5_200).ready).toBe(true);
  });

  it("does not treat duplicate samples as another frame and resets for movement", () => {
    const auto = createAutoCapture();
    auto.update(sheet, width, height, 0);
    expect(auto.update(sheet, width, height, 0).ready).toBe(false);
    const moved: PrecheckPass = { ...sheet, corners: sheet.corners.map(([x, y]) => [x + 30, y]) };
    expect(auto.update(moved, width, height, 400)).toEqual({ steadyForMs: 0, ready: false, moved: true });
    expect(auto.update(moved, width, height, 800).ready).toBe(true);
  });

  it.each([
    { version: 1 },
    { items: 60 },
    { choices: 5 },
    { kind: "MASTER" },
  ] as const)("restarts the hold when the timing strip changes to %j", config => {
    const auto = createAutoCapture();
    auto.update(sheet, width, height, 0);
    const changed: PrecheckPass = { ...sheet, config: { ...sheet.config, ...config } };
    expect(auto.update(changed, width, height, 400)).toEqual({ steadyForMs: 0, ready: false, moved: false });
    expect(auto.update(changed, width, height, 800).ready).toBe(true);
  });
});
