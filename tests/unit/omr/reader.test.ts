import { describe, expect, it } from "vitest";
import { createAutoCapture } from "../../../src/omr/autoCapture";
import { agreeOnReading } from "../../../src/omr/agreement";
import { CORNERS, EDGES, LETTERS, SHEET_H, SHEET_W, buildLayout } from "../../../src/omr/layout";
import type { SheetConfig } from "../../../src/omr/layout";
import { precheck, readSheet } from "../../../src/omr/reader";
import type { ReadResult } from "../../../src/omr/reader";
import { sheetSvg } from "../../../src/omr/sheetSvg";
import { makeSheetPhoto } from "./helpers/synth";
import type { Condition, Truth } from "./helpers/synth";

const configurations: SheetConfig[] = [20, 50, 60, 100].flatMap(items => [
  { items, choices: 4, kind: "MASTER" },
  { items, choices: 5, kind: "PERSONAL" },
]);

function evaluate(result: ReadResult, truth: Truth) {
  const count = { sureCorrect: 0, check: 0, wrongSure: 0 };
  if (!result.ok) return { ...count, check: truth.answers.length };
  expect(result.items.length).toBe(truth.answers.length);
  for (const [index, item] of result.items.entries()) {
    const mark = truth.answers[index];
    const expected = mark === null ? "-" : Array.isArray(mark) ? "*" : LETTERS[mark];
    if (item.confidence === "check") count.check++;
    else if (item.answer === expected) count.sureCorrect++;
    else count.wrongSure++;
  }
  return count;
}

const cases: Array<{ name: string; photo: Condition; allSure?: boolean; mayRejectShadow?: boolean }> = [
  { name: "Normal light, black fill", photo: {}, allSure: true },
  { name: "Normal light, pencil-grey fill", photo: { fill: "pencil", noise: 2 }, allSure: true },
  { name: "Soft shadow across a third", photo: { fill: "pencil", shadow: 0.50, gradient: 0.15, noise: 1.6 }, allSure: true },
  { name: "Hard arm shadow", photo: { hardShadow: true, fill: "pencil" }, mayRejectShadow: true },
  { name: "Dim light", photo: { gain: 0.45, noise: 2.2, fill: "pencil" } },
  { name: "8° rotation and perspective", photo: { rot: 8, keystone: 0.16, tilt: 0.11, fill: "pencil", clutter: true } },
  { name: "Slight paper bend", photo: { bend: 1.65, fill: "pencil", keystone: 0.05 } },
];

describe("synthetic answer-sheet accuracy", () => {
  for (const [caseNumber, { name, photo, allSure, mayRejectShadow }] of cases.entries()) {
    it(name, () => {
      const totals = { sureCorrect: 0, check: 0, wrongSure: 0 };
      let rejected = 0;
      for (const [index, config] of configurations.entries()) {
        const { raster, truth } = makeSheetPhoto(1009 + 52 * caseNumber + index, { ...photo, config });
        const result = readSheet(raster, config);
        if (!result.ok) {
          expect(mayRejectShadow && result.reason === "shadow", JSON.stringify({ config, result })).toBe(true);
          rejected++;
        }
        const counts = evaluate(result, truth);
        expect(counts.wrongSure, `${name} ${config.items}/${config.choices}`).toBe(0);
        if (result.ok && !mayRejectShadow) {
          expect(counts.sureCorrect).toBeGreaterThanOrEqual(config.items * (allSure ? 1 : 0.90));
        }
        totals.sureCorrect += counts.sureCorrect;
        totals.check += counts.check;
        totals.wrongSure += counts.wrongSure;
      }
      console.log(`OMR | ${name} | ${totals.sureCorrect} sure-correct | ${totals.check} check | ${totals.wrongSure} wrong-sure | ${rejected} shadow rejections`);
    }, 45000);
  }

  it("leaves every empty class-number column blank and reads a clear leading-zero number", () => {
    const config = { items: 50, kind: "MASTER", choices: 4 } as const;
    for (const classNumber of ["", "026", "901"]) {
      const { raster } = makeSheetPhoto(432, { config, classNumber, shadow: 0.40 });
      const result = readSheet(raster, config);
      if (!result.ok) throw new Error(result.message);
      expect(result.classNumber).toEqual({
        number: classNumber ? Number(classNumber) : null,
        confidence: "sure",
        digits: Array.from({ length: 3 }, (_, i) => ({ digit: classNumber ? Number(classNumber[i]) : null, confidence: "sure" })),
      });
    }
    const { raster, truth } = makeSheetPhoto(445, { config, classNumber: "026", fill: "light" });
    const result = readSheet(raster);
    if (!result.ok) throw new Error(result.message);
    expect(result.classNumber).toMatchObject({ number: null, confidence: "check" });
    expect(result.classNumber?.digits.every(digit => digit.digit === null)).toBe(true);
    expect(evaluate(result, truth).wrongSure).toBe(0);
  });

  it("decodes the sheet QR from the same tilted photo or retains answers for manual identification", () => {
    const config = { items: 60, choices: 5, kind: "PERSONAL" } as const;
    for (const qr of ["EDNSHT1.42.K7QD", "EDNSHT1.42.?", "EDNSHT1.42.K7QD\n", undefined]) {
      const { raster, truth } = makeSheetPhoto(723, { qr, config, rot: 8, keystone: 0.13, tilt: 0.07 });
      const result = readSheet(raster, config);
      if (!result.ok) throw new Error(result.message);
      expect(evaluate(result, truth)).toEqual({ sureCorrect: 60, check: 0, wrongSure: 0 });
      expect(result.qr).toMatchObject(qr === "EDNSHT1.42.K7QD"
        ? { status: "read", setId: 42, code: "K7QD", text: qr }
        : { status: "qr-unreadable" });
    }
  });

  it("measures the reader on a 4080 × 3060 photo with a QR", () => {
    const config = { items: 100, choices: 5, kind: "PERSONAL" } as const;
    const { raster, truth } = makeSheetPhoto(5531, { w: 4080, h: 3060, config, qr: "EDNSHT1.42.K7QD", fill: "pencil" });
    const times = Array.from({ length: 3 }, () => {
      const result = readSheet(raster, config);
      expect(evaluate(result, truth)).toEqual({ sureCorrect: 100, check: 0, wrongSure: 0 });
      expect(result.ok && result.qr?.status).toBe("read");
      return result.ms;
    });
    const median = [...times].sort((a, b) => a - b)[1];
    console.log(`OMR | 4080 × 3060 | ${times.map(time => time.toFixed(1)).join(", ")} ms | median ${median.toFixed(1)} ms`);
  }, 45000);
});

describe("geometry and capture safeguards", () => {
  it("packs 1 through 100 items in order with room for the two sheet headers", () => {
    for (let items = 1; items <= 100; items++) {
      for (const choices of [4, 5] as const) {
        for (const kind of ["PERSONAL", "MASTER"] as const) {
          const layout = buildLayout({ items, choices, kind });
          const groups = layout.columns.flatMap(column => column.items);
          expect(groups.map(group => group.number)).toEqual(Array.from({ length: items }, (_, index) => index + 1));
          expect(groups.every(group => group.bubbles.length === choices)).toBe(true);
          const bubbles = [...groups, ...layout.classDigits].flatMap(group => group.bubbles);
          expect(bubbles.every(b => b.x - b.r > CORNERS[0].x && b.x + b.r < SHEET_W - 9 && b.y + b.r < SHEET_H - 9)).toBe(true);
          expect(layout.classDigits.length).toBe(kind === "MASTER" ? 3 : 0);
          expect(Boolean(layout.qrArea)).toBe(kind === "PERSONAL");
        }
      }
    }
    expect(EDGES.every(side => side.length >= 3)).toBe(true);
    for (const items of [0, 101, 12.5, NaN]) expect(() => buildLayout({ items, choices: 4, kind: "MASTER" })).toThrow(RangeError);
  });

  it("uses the printable geometry and escapes teacher-entered text", () => {
    const svg = sheetSvg({ items: 20, choices: 4, kind: "PERSONAL" }, {
      subject: "Science & Math", term: 1, test: "Exam", section: "Fictional A",
      name: '<Fictional "Learner">', classNumber: 26, qrText: "EDNSHT1.42.K7QD",
    });
    expect(svg).toContain("Science &amp; Math · Term 1 · Exam");
    expect(svg).toContain("&lt;Fictional &quot;Learner&quot;&gt;");
    expect(svg).toContain('data-qr-text="EDNSHT1.42.K7QD"');
    expect(svg).toContain("Class number 26");
    expect(svg.match(/<circle /g)?.length).toBe(80);
  });

  it("checks the timing mark for item count, choices and sheet kind", () => {
    const { raster } = makeSheetPhoto(240, { config: { items: 83, choices: 5, kind: "MASTER" } });
    expect(precheck(raster)).toMatchObject({ ok: true, config: { items: 83, choices: 5, kind: "MASTER" } });
    for (const expected of [
      { items: 82, choices: 5, kind: "MASTER" },
      { items: 83, choices: 4, kind: "MASTER" },
      { items: 83, choices: 5, kind: "PERSONAL" },
    ] as const) {
      expect(readSheet(raster, expected)).toMatchObject({ ok: false, reason: "sheet-mismatch" });
    }
  });

  it("flags shadow, tilt, blur, distance and missing markers", () => {
    expect(precheck(makeSheetPhoto(190, { hardShadow: true }).raster)).toMatchObject({ ok: false, reason: "shadow" });
    expect(precheck(makeSheetPhoto(191, { keystone: 0.39, tilt: 0.17 }).raster)).toMatchObject({ ok: false, reason: "tilt" });
    expect(precheck(makeSheetPhoto(192, { blur: 3.1 }).raster)).toMatchObject({ ok: false, reason: "blur" });
    expect(precheck(makeSheetPhoto(193, { fit: 0.35 }).raster)).toMatchObject({ ok: false, reason: "too-far" });
    expect(precheck({ width: 240, height: 320, data: new Uint8ClampedArray(240 * 320 * 4).fill(255) }))
      .toMatchObject({ ok: false, reason: "markers-missing" });
  });

  it("refuses localized glare that covers a bubble and darkness that hides the paper", () => {
    const config = { items: 20, kind: "MASTER", choices: 4 } as const;
    const mark = buildLayout(config).columns[0].items[0].bubbles[0];
    expect(readSheet(makeSheetPhoto(181, { config, glare: { ...mark, radius: 3.4 } }).raster))
      .toMatchObject({ ok: false, reason: "glare" });
    expect(readSheet(makeSheetPhoto(182, { config, gain: 0.18 }).raster))
      .toMatchObject({ ok: false, reason: "dark" });
  });

  it("puts disagreement in review, including one unclear identity, and refuses a pair from different learners", () => {
    const config = { items: 24, version: 2, choices: 4, kind: "MASTER" } as const;
    const firstFrame = makeSheetPhoto(838, { config, classNumber: "001" }).raster;
    const first = readSheet(firstFrame);
    const otherNumber = readSheet(makeSheetPhoto(838, { config, classNumber: "007" }).raster);
    if (!first.ok || !otherNumber.ok) throw new Error("Expected two readable class numbers");
    expect(first.classNumber?.number).toBe(1);
    expect(otherNumber.classNumber?.number).toBe(7);
    const { width, height } = firstFrame;
    const items = first.items.map((item, i) => !i ? { ...item, answer: item.answer === "B" ? "C" as const : "B" as const } : item);
    const clear = agreeOnReading(first, { ...first, items }, width, height, [0, 0]);
    expect(clear?.items[0].confidence).toBe("check");
    expect(clear?.items.slice(1)).toEqual(first.items.slice(1));
    const unclear = agreeOnReading(first, { ...first, classNumber: null }, width, height, [0, 0]);
    expect(unclear?.classNumber).toMatchObject({ number: null, confidence: "check", disagreement: true });
    expect(agreeOnReading(first, otherNumber, width, height, [0, 0])).toBeUndefined();
  });

  it("reads every paper size from upright and sideways photos", () => {
    for (const version of [1, 2, 3] as const) for (const rot of [0, 90, 180, 270]) {
      const config = { items: 20, version, choices: 4, kind: "MASTER" } as const;
      const { raster, truth } = makeSheetPhoto(627, { config, rot, classNumber: "001" });
      const result = readSheet(raster);
      expect(result.ok && (result.config.version ?? 1)).toBe(version);
      expect(evaluate(result, truth)).toEqual({ sureCorrect: config.items, check: 0, wrongSure: 0 });
      expect(result.ok && result.classNumber?.number, `size ${version}, rotation ${rot}°`).toBe(1);
    }
  });

  it("tracks photographed corners, pauses on a real move, and restarts for another layout or bad frame", () => {
    const first = makeSheetPhoto(298, {}).raster;
    const move = makeSheetPhoto(298, { rot: 8 }).raster;
    const changed = makeSheetPhoto(298, { config: { items: 60, choices: 4, kind: "MASTER" } }).raster;
    const capture = createAutoCapture();
    const check = (frame: typeof first, now: number) => capture.update(precheck(frame), frame.width, frame.height, now);

    expect(check(first, 0).ready).toBe(false);
    expect(check(first, 400).ready).toBe(true);
    expect(check(move, 580)).toEqual({ ready: false, steadyForMs: 0, moved: true });
    expect(check(move, 1000).ready).toBe(true);
    expect(check(changed, 1410)).toEqual({ ready: false, steadyForMs: 0, moved: true });
    const unreadable = { ...first, data: new Uint8ClampedArray(0) };
    expect(check(unreadable, 1500).ready).toBe(false);
    expect(check(first, 1600)).toEqual({ ready: false, steadyForMs: 0, moved: false });
  });
});
