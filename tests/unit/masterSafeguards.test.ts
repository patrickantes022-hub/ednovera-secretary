import { describe, expect, it } from "vitest";
import { agreeOnReading, createSheetWatch } from "../../src/omr/agreement";
import { readSheet, type PrecheckFailure, type PrecheckPass } from "../../src/omr/reader";
import { removeCaptures } from "../../src/scanBatch";
import { withSheetIds, type AnswerDraft, type AnswerTest, type PhoneAnswers } from "../../src/storage";
import { makeSheetPhoto } from "./omr/helpers/synth";

const config = { items: 24, version: 2, choices: 4, kind: "MASTER" } as const;
const marks = (set: number[]) => Array.from({ length: 30 }, (_, i) => set.includes(i) ? 180 : 0);
const seen = (signature: number[]): PrecheckPass => ({ ok: true, config, corners: [[0, 0], [1, 0], [1, 1], [0, 1]], signature });
const failed = (reason: PrecheckFailure["reason"]): PrecheckFailure => ({ ok: false, reason, message: "" });

describe("two-frame agreement needs one physical capture", () => {
  const frame = makeSheetPhoto(838, { config, classNumber: "001" }).raster;
  const reading = readSheet(frame);
  if (!reading.ok) throw new Error("Expected a readable fictional sheet");
  const agree = (a: number, b: number) => agreeOnReading(reading, reading, frame.width, frame.height, [a, b]);

  it("does not confirm equal readings from sheet 1 and sheet 2", () => {
    const watch = createSheetWatch();
    watch.observe(seen(marks([1, 11, 21])));
    const frameA = watch.current();
    watch.observe(failed("markers-missing"));
    watch.observe(seen(marks([1, 11, 21])));
    const frameB = watch.current();
    expect(agree(frameA, frameB)).toBeUndefined();
    expect(agree(frameB, frameB)).toBeDefined();
  });

  it("also resets when the marks change in two preview frames in a row", () => {
    const watch = createSheetWatch();
    watch.observe(seen(marks([1, 2, 3])));
    const before = watch.current();
    watch.observe(seen(marks([11, 12, 13])));
    expect(watch.current()).toBe(before);
    watch.observe(seen(marks([11, 12, 13])));
    expect(watch.current()).not.toBe(before);
  });

  it("keeps one sheet through blur, glare and a single odd frame", () => {
    const watch = createSheetWatch();
    watch.observe(seen(marks([1, 2, 3])));
    const before = watch.current();
    for (const check of [failed("blur"), failed("glare"), failed("dark"), seen(marks([11, 12, 13])), seen(marks([1, 2, 3]))]) {
      watch.observe(check);
    }
    expect(watch.current()).toBe(before);
  });
});

describe("a batch keeps what was not sent or replaced", () => {
  const draft = (id: string, position: number): AnswerDraft => ({ id, position, items: [], crops: {} });
  const test = {
    session: {} as AnswerTest["session"],
    sheets: [{ id: "a", s: "ABC", k: 1, a: "A" }, { id: "c", s: "ABC", k: 3, a: "C" }],
    pending: [draft("b", 1), draft("d", 3)],
  } satisfies AnswerTest;

  it("clears only the sent ids and keeps every flagged sheet in order", () => {
    const rest = removeCaptures(test, capture => !("items" in capture) && ["a", "c", "unknown"].includes(capture.id));
    expect(rest.sheets).toEqual([]);
    expect(rest.pending.map(item => [item.id, item.position])).toEqual([["b", 0], ["d", 1]]);
  });

  it("never clears a sheet that was not in the batch", () => {
    const rest = removeCaptures(test, capture => capture.id === "a");
    expect(rest.sheets.map(sheet => sheet.id)).toEqual(["c"]);
    expect(rest.pending.map(item => [item.id, item.position])).toEqual([["b", 0], ["d", 2]]);
  });

  it("gives scans saved by an older version an id of their own", () => {
    const old = { pin: { salt: "", hash: "" }, revision: "r", tests: { 1: { session: {}, sheets: [{ s: "ABC", k: 1, a: "A" }, { s: "ABC", k: 2, a: "A" }] } } };
    const ids = withSheetIds(old as unknown as PhoneAnswers).tests[1].sheets.map(sheet => sheet.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every(Boolean)).toBe(true);
  });
});
