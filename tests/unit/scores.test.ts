import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { deflateSync } from "fflate";
import jsQR from "jsqr";
import { decryptFile, encryptFile, RequestScanner, scoresText, SetupScanner, type ScoresRequest } from "../../src/format";
import {
  acceptRequest, formatX100, hasUnsent, itemsOf, makeScoresFile, markSent, parseX100, progress, removeTest, setItems, setScore,
  testRoster, wrongClass, type PhoneTest,
} from "../../src/scores";
import { refreshRoster, type PhoneClass } from "../../src/storage";
import vectors from "../../format/TEST_VECTORS.json";
import { qrImage } from "../qr-image";

const scores = vectors.scores;
const setup = new SetupScanner().read(vectors.setup.parts[0])!.setup!;
const code = (id: number) => vectors.learnerCodes[id - 1].code4;
const [VEDR, MZIQ, G3J6, PUBY] = [code(1), code(2), code(7), code(12)];
const MATH = scores.event.mathematicsSubjectId;
const FILIPINO = scores.event.filipinoSubjectId;

function request() {
  const scanner = new RequestScanner();
  let result;
  for (const part of scores.request.parts) result = scanner.read(part);
  return result!.request!;
}

function phone(): PhoneClass {
  return { setup, pin: { salt: "", hash: "" }, days: {}, revision: "test" };
}

function withTest(): { current: PhoneClass; test: PhoneTest } {
  const { next } = acceptRequest(phone(), request());
  return { current: next, test: next.tests![String(scores.event.id)] };
}

/** The adviser's vector file, built from entered values. The vector's Filipino 41 is above its 40 items (Rust refuses it), so it is stored directly. */
function vectorState(): PhoneClass {
  const { current, test } = withTest();
  const entered: PhoneTest = {
    ...test,
    touches: 2,
    entries: {
      [MATH]: { items: null, scores: { [VEDR]: "42", [MZIQ]: "0", [G3J6]: "37.5", [PUBY]: "30" }, order: 1, dirty: true },
      [FILIPINO]: { items: "40", scores: { [VEDR]: "39", [MZIQ]: "41" }, order: 2, dirty: true },
    },
  };
  return { ...current, tests: { [String(test.eventId)]: entered } };
}

describe("test QR (EDNSCR1 and EDNSCR2)", () => {
  it("rebuilds the exact Rust request from its parts, in any order, ignoring repeats and foreign sets", () => {
    const [first, ...rest] = [...scores.request.parts].reverse();
    const scanner = new RequestScanner();
    const progressed = scanner.read(first);
    if (scores.request.parts.length > 1) {
      expect(progressed?.json).toBeUndefined();
      expect(scanner.read(first)).toBeUndefined();
    }
    expect(scanner.read(vectors.setup.parts[0])).toBeUndefined();
    let result = progressed;
    for (const part of rest) result = scanner.read(part);
    expect(result?.json).toBe(scores.request.json);
    expect(result?.request).toEqual(JSON.parse(scores.request.json));
  });

  it("reads the vector request as the documented test", () => {
    const parsed = request();
    expect(parsed).toMatchObject({ v: 1, kind: "scores", linkId: vectors.link.linkId, eventId: scores.event.id, title: "First Quarterly Exam", date: "2026-10-01" });
    expect(parsed.subjects).toEqual([
      { i: FILIPINO, c: "FILI", n: "Filipino", items: null, locked: false },
      { i: MATH, c: "MATH", n: "Mathematics", items: "50", locked: true },
    ]);
  });

  it.each(scores.request.parts.map((part, index) => [index + 1, part] as const))("decodes independently rendered vector image %i", (_index, text) => {
    const { pixels, width } = qrImage(text);
    expect(jsQR(pixels, width, width, { inversionAttempts: "dontInvert" })?.data).toBe(text);
  });

  it("checks the set digest and refuses versions and shapes it cannot read", () => {
    const bad = scores.request.legacyParts[0].replace(/^EDNSCR1\.[a-f0-9]{8}/, "EDNSCR1.ffffffff");
    expect(() => new RequestScanner().read(bad)).toThrow(/could not be read/);
    const make = (value: unknown) => {
      const bytes = deflateSync(new TextEncoder().encode(JSON.stringify(value)));
      return `EDNSCR1.${bytesToHex(sha256(bytes).slice(0, 4))}.1.1.${Buffer.from(bytes).toString("base64url")}`;
    };
    const good = JSON.parse(scores.request.json);
    expect(() => new RequestScanner().read(make({ ...good, v: 2 }))).toThrow(/Update the app/);
    for (const broken of [{ ...good, kind: "attendance" }, { ...good, linkId: "xyz" }, { ...good, date: "2026-13-40" },
      { ...good, subjects: [{ i: 1, c: "A", n: "A", items: "0", locked: false }] }, { ...good, subjects: [{ i: 1, c: "A", n: "A", items: null, locked: false }, { i: 1, c: "B", n: "B", items: null, locked: false }] }]) {
      expect(() => new RequestScanner().read(make(broken))).toThrow(/could not be read/);
    }
  });
});

describe("a test on the phone", () => {
  it("is only accepted for the same class (link), and refuses another one", () => {
    const other: ScoresRequest = { ...request(), linkId: "1234567890abcdef" };
    expect(() => acceptRequest(phone(), other)).toThrow(wrongClass);
    expect(wrongClass).toBe("This test code is for another class. Scan the test code for the class shown on Home.");
    const { added } = acceptRequest(phone(), request());
    expect(added).toBe(true);
  });

  it("warns when the test was made for a newer class list than the phone has", () => {
    expect(acceptRequest(phone(), request()).olderList).toBe(false);
    expect(acceptRequest(phone(), { ...request(), rosterVersion: setup.rosterVersion + 1 }).olderList).toBe(true);
  });

  it("scanning again replaces the subject list and KEEPS the entered items and scores", () => {
    let { current, test } = withTest();
    const typed = setItems(current, test, FILIPINO, "40");
    expect(typed.ok).toBe(true);
    current = (typed as { next: PhoneClass }).next;
    test = current.tests![String(test.eventId)];
    const scored = setScore(current, test, FILIPINO, VEDR, "39");
    current = (scored as { next: PhoneClass }).next;
    const again: ScoresRequest = { ...request(), title: "Renamed Exam", subjects: [...request().subjects, { i: 99, c: "ART", n: "Arts", items: null, locked: false }] };
    const result = acceptRequest(current, again);
    expect(result.added).toBe(false);
    const kept = result.next.tests![String(test.eventId)];
    expect(kept.title).toBe("Renamed Exam");
    expect(kept.subjects).toHaveLength(3);
    expect(kept.entries[String(FILIPINO)]).toMatchObject({ items: "40", scores: { [VEDR]: "39" } });
  });

  it("lists only learners on the roster ON the test date, boys then girls", () => {
    const { test } = withTest();
    const names = testRoster(setup, test).map(learner => learner.n);
    expect(names).not.toContain("LACSON, Faith U."); // joined 2026-10-05
    expect(names).not.toContain("ILAGAN, Carla"); // left 2026-09-30
    expect(names).toContain("DOMINGO, Rafael S."); // back from 2026-09-01
    expect(names).toHaveLength(10);
    const sexes = testRoster(setup, test).map(learner => learner.s);
    expect(sexes).toEqual([...sexes].sort((a, b) => (a === "M" ? 0 : 1) - (b === "M" ? 0 : 1)));
  });
});

describe("items and scores", () => {
  it("does not let the secretary change items the teacher set (locked)", () => {
    const { current, test } = withTest();
    expect(itemsOf(test, test.subjects.find(item => item.i === MATH)!)).toBe("50");
    expect(setItems(current, test, MATH, "60")).toEqual({ ok: false, message: "Your teacher locked Total items. Ask them to change it in Form 14 if it needs correcting." });
  });

  it("takes items from the secretary only as a positive number, and not below a score already entered", () => {
    const { current, test } = withTest();
    for (const bad of ["", "0", "-5", "abc", "1.234", "1e3", "40."]) expect(setItems(current, test, FILIPINO, bad).ok, bad).toBe(false);
    const ok = setItems(current, test, FILIPINO, "40.50");
    expect(ok.ok).toBe(true);
    const next = (ok as { next: PhoneClass }).next;
    const test2 = next.tests![String(test.eventId)];
    expect(itemsOf(test2, test2.subjects.find(item => item.i === FILIPINO)!)).toBe("40.5");
    const scored = (setScore(next, test2, FILIPINO, VEDR, "40") as { next: PhoneClass }).next;
    const test3 = scored.tests![String(test.eventId)];
    expect(setItems(scored, test3, FILIPINO, "39").ok).toBe(false);
  });

  it("refuses a score above the items, bad text, and any score before the items are set", () => {
    const { current, test } = withTest();
    expect(setScore(current, test, FILIPINO, VEDR, "10")).toEqual({ ok: false, message: "Total items is blank. Enter it before entering scores." });
    expect(setScore(current, test, MATH, VEDR, "50.01")).toEqual({ ok: false, message: "This score is above the 50 total items. Enter a score from 0 to 50." });
    expect(setScore(current, test, MATH, VEDR, "51").ok).toBe(false);
    for (const bad of ["abc", "-1", "5.", "1e2", "1.234", "4 2"]) expect(setScore(current, test, MATH, VEDR, bad).ok, bad).toBe(false);
    expect(setScore(current, test, MATH, VEDR, "50").ok).toBe(true);
    const withItems = (setItems(current, test, FILIPINO, "40") as { next: PhoneClass }).next;
    const test2 = withItems.tests![String(test.eventId)];
    expect(setScore(withItems, test2, FILIPINO, MZIQ, "41").ok).toBe(false); // the vector's 41 of 40
  });

  it("keeps a blank as no entry (never 0) and a typed 0 as a real 0; Clear removes it again", () => {
    const { current, test } = withTest();
    expect(setScore(current, test, MATH, VEDR, "")).toEqual({ ok: true, next: current });
    const zero = (setScore(current, test, MATH, VEDR, "0") as { next: PhoneClass }).next;
    let t = zero.tests![String(test.eventId)];
    expect(t.entries[String(MATH)].scores).toEqual({ [VEDR]: "0" });
    expect(progress(setup, t, MATH)).toEqual({ entered: 1, total: 10 });
    const cleared = (setScore(zero, t, MATH, VEDR, "  ") as { next: PhoneClass }).next;
    t = cleared.tests![String(test.eventId)];
    expect(t.entries[String(MATH)].scores).toEqual({});
    expect(progress(setup, t, MATH).entered).toBe(0);
  });

  it("uses the same number rules as Rust", () => {
    for (const [text, x100] of [["0", 0], ["42", 4200], ["37.5", 3750], ["37,50", 3750], ["0.05", 5], ["999999.99", 99999999]] as const) expect(parseX100(text)).toBe(x100);
    for (const bad of ["", "-1", "1e2", "5.", ".5", "+5", "1.234", "1234567", "N/A"]) expect(parseX100(bad), bad).toBeNull();
    expect([2000, 1750, 1725, 5, 0, 105].map(formatX100)).toEqual(["20", "17.5", "17.25", "0.05", "0", "1.05"]);
  });
});

describe("the scores file", () => {
  const { nonceHex, fileHex, plaintext, fileText } = scores.scoresFile;
  const createdAt = JSON.parse(plaintext).createdAt as string;

  it("builds the exact Rust plaintext from the entered values (untouched learners and locked items absent)", () => {
    expect(JSON.stringify(makeScoresFile(setup, vectorState().tests![String(scores.event.id)], createdAt))).toBe(plaintext);
  });

  it("encrypts byte for byte with the vector nonce, wraps the exact text envelope and decrypts back", () => {
    const file = makeScoresFile(setup, vectorState().tests![String(scores.event.id)], createdAt);
    const bytes = encryptFile(setup, file, hexToBytes(nonceHex));
    expect(bytesToHex(bytes)).toBe(fileHex);
    expect(scoresText(bytes)).toBe(fileText);
    expect(fileText.split("\n")[0]).toBe("EDNOVERA SECRETARY SCORES v1 - open this file in Ednovera (Form 14 > Import secretary's scores)");
    expect(decryptFile(setup, bytes)).toBe(plaintext);
  });

  it("is refused for a different link id (the header is authenticated)", () => {
    const bytes = hexToBytes(fileHex);
    expect(() => decryptFile({ ...setup, linkId: "1234567890abcdef" }, bytes)).toThrow();
  });

  it("sends only the subjects changed since the last send, with no 0 for an untouched learner", () => {
    let { current, test } = withTest();
    expect(makeScoresFile(setup, test, createdAt).subjects).toEqual([]);
    expect(hasUnsent(test)).toBe(false);
    current = (setScore(current, test, MATH, VEDR, "42") as { next: PhoneClass }).next;
    test = current.tests![String(test.eventId)];
    expect(makeScoresFile(setup, test, createdAt)).toEqual({
      format: 1, kind: "scores", rosterVersion: setup.rosterVersion, createdAt, eventId: scores.event.id,
      subjects: [{ i: MATH, scores: [[VEDR, "42"]] }],
    });
    expect(hasUnsent(test)).toBe(true);
    // Confirmed as sent: nothing is unsent. Editing again makes it unsent again.
    current = markSent(current, test.eventId, [MATH]);
    test = current.tests![String(test.eventId)];
    expect(hasUnsent(test)).toBe(false);
    expect(makeScoresFile(setup, test, createdAt).subjects).toEqual([]);
    current = (setScore(current, test, MATH, MZIQ, "0") as { next: PhoneClass }).next;
    test = current.tests![String(test.eventId)];
    expect(hasUnsent(test)).toBe(true);
    expect(makeScoresFile(setup, test, createdAt).subjects).toEqual([{ i: MATH, scores: [[VEDR, "42"], [MZIQ, "0"]] }]);
  });

  it("sends the secretary's own items, in the order subjects were first touched, and never a locked subject's items", () => {
    let { current, test } = withTest();
    current = (setItems(current, test, FILIPINO, "40") as { next: PhoneClass }).next;
    test = current.tests![String(test.eventId)];
    current = (setScore(current, test, MATH, G3J6, "37.5") as { next: PhoneClass }).next;
    test = current.tests![String(test.eventId)];
    current = (setScore(current, test, FILIPINO, VEDR, "39") as { next: PhoneClass }).next;
    test = current.tests![String(test.eventId)];
    const file = makeScoresFile(setup, test, createdAt);
    expect(file.subjects).toEqual([
      { i: FILIPINO, items: "40", scores: [[VEDR, "39"]] },
      { i: MATH, scores: [[G3J6, "37.5"]] },
    ]);
    // A locked subject whose state somehow holds items still never sends them.
    const forged = { ...test, entries: { ...test.entries, [String(MATH)]: { ...test.entries[String(MATH)], items: "60" } } };
    expect(makeScoresFile(setup, forged, createdAt).subjects.find(item => item.i === MATH)).toEqual({ i: MATH, scores: [[G3J6, "37.5"]] });
  });

  it("a subject with only items entered is sent; one with nothing is not", () => {
    const { current, test } = withTest();
    const typed = (setItems(current, test, FILIPINO, "30") as { next: PhoneClass }).next;
    expect(makeScoresFile(setup, typed.tests![String(test.eventId)], createdAt).subjects).toEqual([{ i: FILIPINO, items: "30", scores: [] }]);
  });
});

describe("class list refresh and removal", () => {
  it("moves entered scores to the longer learner codes", () => {
    const state = vectorState();
    const learners = setup.learners.map((learner, i) => ({ ...learner, c: vectors.learnerCodes[i].code5 }));
    const refreshed = refreshRoster(state, { ...setup, rosterVersion: 4, learners });
    const entry = refreshed.tests![String(scores.event.id)].entries[String(MATH)];
    expect(Object.keys(entry.scores)).toEqual([vectors.learnerCodes[0].code5, vectors.learnerCodes[1].code5, vectors.learnerCodes[6].code5, vectors.learnerCodes[11].code5]);
  });

  it("removes one test and its scores", () => {
    const state = vectorState();
    expect(removeTest(state, scores.event.id).tests).toEqual({});
  });
});
