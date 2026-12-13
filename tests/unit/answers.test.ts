import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import vectors from "../../format/TEST_VECTORS.json";
import {
  alreadyScanned, differentTestMessage, learnerIdentity, matchLearner, paperMismatchMessage,
  prepareReview, resolveItem, reviewedAnswers, sheetMismatchMessage,
} from "../../src/answerReview";
import {
  AnswerSessionScanner, answersFileKey, answersText, decryptAnswers, encryptAnswers, fromBase64Url,
  type AnswerSession, type AnswersFile,
} from "../../src/format";

import { readSheet } from "../../src/omr/reader";
import { makeSheetPhoto } from "./omr/helpers/synth";

const { answerSheets } = vectors;
const session: AnswerSession = JSON.parse(answerSheets.session.json);
const master: AnswerSession = { ...session, sheet: "MASTER" };
const personalQr = (code: string, setId = session.set) => ({
  status: "read" as const, code, setId, text: `EDNSHT1.${setId}.${code}`,
});

describe("FORMAT 10 answer-sheet vectors", () => {
  for (const fixture of [answerSheets.session, answerSheets.sessionMultiPart]) {
    it(`reassembles and verifies ${fixture.parts.length} QR part(s)`, () => {
      const scanner = new AnswerSessionScanner();
      const parts = [...fixture.parts].reverse();
      let actual;
      for (const part of parts) {
        actual = scanner.read(part);
        expect(scanner.read(part)).toBeUndefined();
      }
      expect(actual?.json).toBe(fixture.json);
      expect(actual?.session).toEqual(JSON.parse(fixture.json));
    });
  }

  for (const mode of ["personal", "master"] as const) {
    const fixture = answerSheets.returnedFile[mode];
    it(`builds the byte-exact ${mode} file and authenticates it`, () => {
      const config = mode === "master" ? master : session;
      const file: AnswersFile = JSON.parse(fixture.plaintext);
      const actual = encryptAnswers(config, file.sheets, hexToBytes(fixture.nonceHex));
      expect(bytesToHex(answersFileKey(fromBase64Url(config.key)))).toBe(fixture.fileKeyHex);
      expect(bytesToHex(actual.subarray(7, 15))).toBe(fixture.idFieldHex);
      expect(bytesToHex(actual)).toBe(fixture.fileHex);
      expect(answersText(actual)).toBe(fixture.fileText);
      expect(decryptAnswers(config, hexToBytes(fixture.fileHex))).toBe(fixture.plaintext);
      for (let i = 0; i < actual.length; i++) {
        const damaged = actual.slice();
        damaged[i] ^= 1;
        expect(() => decryptAnswers(config, damaged)).toThrow();
      }
    });
  }

  it("retains duplicates and an unknown identity in scan order", () => {
    const sheets = [
      { c: "K3ZN", a: "A".repeat(60) },
      { c: "ZZZZ", a: "-".repeat(60) },
      { c: "K3ZN", a: "*".repeat(60) },
    ];
    expect(JSON.parse(decryptAnswers(session, encryptAnswers(session, sheets))).sheets).toEqual(sheets);
  });
});

describe("explaining detected sheet settings", () => {
  const expected = { items: 60, choices: 4, kind: "PERSONAL" } as const;
  const qr = personalQr(session.learners[0].c);
  const answers = Array.from({ length: 50 }, () => 0);

  it("explains the detected item count and matching learner QR of a half-page sheet", () => {
    const config = { ...expected, items: 50, version: 3 } as const;
    const { raster } = makeSheetPhoto(298, { config, answers, qr: qr.text, w: 1050, h: 800 });
    const reading = readSheet(raster, expected);
    expect(reading).toMatchObject({ ok: false, reason: "sheet-mismatch", config, qr });
    if (reading.ok || !reading.config) throw new Error("Expected a settings mismatch");
    expect(sheetMismatchMessage(session, reading.config, reading.qr)).toContain("printed for 50 items, but the test now has 60");
    expect(sheetMismatchMessage(session, reading.config)).toContain("printed for 50 items, but the open test has 60");
  });

  it("warns about a different cut size or legacy layout only when the session specifies a size", () => {
    const config = { ...expected, items: 20, version: 3 } as const;
    const { raster } = makeSheetPhoto(298, { config, w: 1050, h: 800 });
    const reading = readSheet(raster, config);
    expect(reading.ok).toBe(true);
    if (!reading.ok) throw new Error(reading.message);
    expect(paperMismatchMessage({ ...session, paperVersion: 2 }, reading.config)).toContain("2-per-page size, but the test is set to 4-per-page");
    expect(paperMismatchMessage({ ...session, paperVersion: 2 }, expected)).toContain("full-page (older layout)");
    expect(paperMismatchMessage(session, reading.config)).toBeUndefined();
    const blank = { ...raster, data: new Uint8ClampedArray(raster.data.length).fill(255) };
    expect(readSheet(blank)).toMatchObject({ ok: false, reason: "markers-missing", message: expect.stringContaining("Fit all four black corner squares") });
  });

  it("names a different test only when its personal sheet QR matches a saved learner", () => {
    const other = { ...session, title: "General Science · Summative Test 2", set: session.set + 1 };
    const otherQr = personalQr(qr.code, other.set);
    const { raster } = makeSheetPhoto(298, { config: expected, qr: otherQr.text });
    const reading = readSheet(raster, expected);
    expect(reading).toMatchObject({ ok: true, qr: otherQr });
    expect(differentTestMessage(session, reading.qr, [other])).toContain("(General Science · Summative Test 2)");
    expect(differentTestMessage(session, reading.qr, [{ ...other, learners: [] }])).toBe(
      "This sheet belongs to a different test. Open that test in Ednovera and scan its session code.",
    );
  });
});

describe("identifying and reviewing an answer sheet", () => {
  it("matches a personal QR by exact code, and refuses the same code from another set", () => {
    const learner = session.learners[0];
    expect(matchLearner(session, { qr: personalQr(learner.c), classNumber: null })).toEqual({ kind: "matched", learner });
    expect(matchLearner(session, { qr: personalQr(learner.c + "A"), classNumber: null })).toMatchObject({
      kind: "choose", unmatched: { c: learner.c + "A" },
    });
    expect(matchLearner(session, { qr: personalQr(learner.c, session.set + 1), classNumber: null })).toEqual({ kind: "other-test" });
    expect(matchLearner(session, { qr: null, classNumber: null })).toMatchObject({ kind: "choose" });
  });

  it("matches a sure class number within the selected master section", () => {
    const section = master.sections[1].i;
    const digits = [0, 0, 1].map(digit => ({ confidence: "sure" as const, digit }));
    const classNumber = { confidence: "sure" as const, number: 1, digits };
    expect(matchLearner(master, { qr: null, classNumber }, section)).toEqual({
      kind: "matched", learner: master.learners.find(learner => learner.s === section && learner.k === 1),
    });
    expect(matchLearner(master, { qr: null, classNumber: { ...classNumber, confidence: "check" } }, section))
      .toMatchObject({ kind: "choose" });
    expect(matchLearner(master, { qr: null, classNumber: { ...classNumber, number: 999 } }, section))
      .toMatchObject({ kind: "choose", message: expect.stringContaining("No learner has class number 999 in this section"),
        unmatched: { s: section, k: 999 } });
    expect(alreadyScanned([{ s: section, k: 1, a: "-" }], { s: section, k: 1 })).toBe(true);
    expect(alreadyScanned([{ s: section, k: 1, a: "-" }], { s: master.sections[0].i, k: 1 })).toBe(false);
    expect(alreadyScanned([{ c: session.learners[0].c, a: "-" }], learnerIdentity(session, session.learners[0]))).toBe(true);
  });

  it("explains missing and doubled class-number rows", () => {
    const section = master.sections[0].i;
    const blank = { digit: null, confidence: "sure" } as const;
    const last = { digit: 1, confidence: "sure" } as const;
    const incomplete = { confidence: "check", number: null, digits: [blank, blank, last] } as const;
    expect(matchLearner(master, { qr: null, classNumber: { ...incomplete, digits: [...incomplete.digits] } }, section))
      .toMatchObject({ kind: "choose", message: expect.stringContaining("Only one row is shaded") });
    expect(matchLearner(master, { qr: null, classNumber: { ...incomplete,
      digits: [blank, { digit: null, confidence: "check", issue: "double" }, last] } }, section))
      .toMatchObject({ kind: "choose", message: expect.stringContaining("Two bubbles in the tens row") });
  });

  it("blocks Next sheet until every check is resolved and preserves blank and double marks", () => {
    const items = prepareReview([
      { answer: "-", confidence: "check" },
      { answer: "*", confidence: "sure" },
      { answer: "B", confidence: "check" },
      { answer: "D", confidence: "sure" },
    ]);
    expect(reviewedAnswers(items)).toBeUndefined();
    resolveItem(items[0]);
    resolveItem(items[1]);
    expect(reviewedAnswers(items)).toBeUndefined();
    resolveItem(items[2], "C");
    expect(reviewedAnswers(items)).toBe("-*CD");
  });
});
