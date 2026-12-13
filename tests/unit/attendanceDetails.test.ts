// Attendance details (FORMAT.md section 11): the capability, the version 2 file, what an older desktop gets, what
// stays on the phone, and Secretary 1.3.1's reading of a new class code. All data is fictional.
import { describe, expect, it, vi } from "vitest";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { deflateSync } from "fflate";
import { attendanceText, decryptFile, encryptFile, SetupScanner, type Setup } from "../../src/format";
import { basicLosses, dataFormat, makeAttendanceFile, refreshRoster, sentDays, type PhoneClass } from "../../src/storage";
import { SetupScanner as SetupScanner131 } from "../fixtures/format-1.3.1";
import vectors from "../../format/TEST_VECTORS.json";

// The editor module draws with view.ts, which looks for the app element when it loads.
vi.hoisted(() => { Object.assign(globalThis, { document: { querySelector: () => null } }); });
const { choiceOf, choose, editorHtml, entryText } = await import("../../src/markEditor");

const setup = new SetupScanner().read(vectors.setup.parts[0])!.setup!;
const basicSetup: Setup = { ...setup };
delete basicSetup.attendanceFileMax;

function qrPart(json: unknown) {
  const bytes = deflateSync(new TextEncoder().encode(JSON.stringify(json)));
  return `EDNSET1.${bytesToHex(sha256(bytes).slice(0, 4))}.1.1.${Buffer.from(bytes).toString("base64url")}`;
}

// VEDR left class at 10:24, MZIQ is absent with a reason and a letter, MYQS arrived at 8:11, XS5U is an earlier "Late".
function phone(of: Setup): PhoneClass {
  return {
    setup: of, pin: { salt: "", hash: "" }, revision: "test",
    days: {
      "2026-10-01": {
        marks: { VEDR: "tardy", MZIQ: "absent", MYQS: "tardy", XS5U: "tardy" },
        details: {
          VEDR: { kind: "CUTTING_CLASS", minute: 624 },
          MZIQ: { reason: "SICK", letterBrought: true },
          MYQS: { kind: "LATE_ARRIVAL", minute: 491 },
        },
        sentAt: null, lastSentAt: null,
      },
      "2026-10-02": { marks: { VEDR: "tardy" }, details: { VEDR: { kind: "CUTTING_CLASS" } }, sentAt: null, lastSentAt: null },
    },
  };
}

describe("the capability in the class code", () => {
  it("is read only when it is exactly 2", () => {
    expect(setup.attendanceFileMax).toBe(2);
    for (const value of [undefined, 1, 3, "2", true, null, { max: 2 }]) {
      const read = new SetupScanner().read(qrPart({ ...basicSetup, attendanceFileMax: value }))!.setup!;
      expect(read, String(value)).toEqual(basicSetup);
    }
  });

  it.each([vectors.setup, vectors.setupMultiPart])("Secretary 1.3.1 still reads the new desktop's code and ignores it", ({ parts, json }) => {
    expect(json).toContain('"attendanceFileMax":2');
    const scanner = new SetupScanner131();
    let result: ReturnType<typeof scanner.read>;
    for (const part of parts) result = scanner.read(part);
    const expected = JSON.parse(json);
    delete expected.attendanceFileMax;
    expect(result!.setup).toEqual(expected);
  });
});

describe("the version 2 file", () => {
  const { nonceHex, fileHex, plaintext, fileText } = vectors.attendanceFileV2;
  const bytes = hexToBytes(fileHex);

  it("matches the desktop byte for byte and as text", () => {
    expect(bytesToHex(encryptFile(setup, JSON.parse(plaintext), hexToBytes(nonceHex)))).toBe(fileHex);
    expect(attendanceText(bytes)).toBe(fileText);
    expect(decryptFile(setup, bytes)).toBe(plaintext);
  });

  it.each([0, 6, 7, 15, 39, bytes.length - 1])("refuses tampering at byte %i", offset => {
    const changed = bytes.slice();
    changed[offset] ^= 1;
    expect(() => decryptFile(setup, changed)).toThrow();
  });

  it("cannot be relabelled as the basic version", () => {
    const relabelled = bytes.slice();
    relabelled[6] = "1".charCodeAt(0);
    expect(() => decryptFile(setup, relabelled)).toThrow();
  });

  it("carries kinds, times and suggestions and nothing the teacher decides", () => {
    const file = makeAttendanceFile(phone(setup), "");
    expect(file.format).toBe(2);
    expect(file.days).toEqual([
      {
        date: "2026-10-01", absent: ["MZIQ"], tardy: ["VEDR", "MYQS", "XS5U"],
        // The earlier "Late" has no kind and none is invented for it.
        tardyDetails: [{ c: "VEDR", kind: "CUTTING_CLASS", minute: 624 }, { c: "MYQS", kind: "LATE_ARRIVAL", minute: 491 }],
        absenceSuggestions: [{ c: "MZIQ", reason: "SICK", letterBrought: true }],
      },
      { date: "2026-10-02", absent: [], tardy: ["VEDR"], tardyDetails: [{ c: "VEDR", kind: "CUTTING_CLASS" }] },
    ]);
    expect(JSON.stringify(file)).not.toMatch(/classification|excused|received|note/i);
    expect(basicLosses(phone(setup), "")).toEqual({ late: [], left: [], absent: [] });
  });
});

describe("an older desktop", () => {
  it("gets the basic file, with everyone who left class still counted as tardy", () => {
    const file = makeAttendanceFile(phone(basicSetup), "");
    expect(file.format).toBe(1);
    expect(file.days).toEqual([
      { date: "2026-10-01", absent: ["MZIQ"], tardy: ["VEDR", "MYQS", "XS5U"] },
      { date: "2026-10-02", absent: [], tardy: ["VEDR"] },
    ]);
    expect(attendanceText(encryptFile(basicSetup, file)).split("\n")[0]).toMatch(/ATTENDANCE v1 /);
    expect(JSON.stringify(file)).not.toMatch(/kind|minute|reason|letter|SICK|CUTTING/);
  });

  it("is told exactly which marks lose something", () => {
    expect(basicLosses(phone(basicSetup), "")).toEqual({
      late: [{ date: "2026-10-01", code: "MYQS" }],
      left: [{ date: "2026-10-01", code: "VEDR" }, { date: "2026-10-02", code: "VEDR" }],
      absent: [{ date: "2026-10-01", code: "MZIQ" }],
    });
    const plain = phone(basicSetup);
    plain.days = { "2026-10-01": { marks: { MYQS: "tardy", MZIQ: "absent" }, details: { MYQS: { kind: "LATE_ARRIVAL" } }, sentAt: null, lastSentAt: null } };
    expect(basicLosses(plain, "")).toEqual({ late: [], left: [], absent: [] });
    expect(basicLosses(phone(basicSetup), "2026-11")).toEqual({ late: [], left: [], absent: [] });
  });
});

describe("what stays on the phone", () => {
  it("removes times, reasons and ticks from confirmed days only", () => {
    const before = phone(setup);
    const days = sentDays(before.days, ["2026-10-01"], "2026-10-03T00:00:00.000Z", "2026-10-03");
    expect(days["2026-10-01"]).toEqual({
      marks: before.days["2026-10-01"].marks,
      details: { VEDR: { kind: "CUTTING_CLASS" }, MYQS: { kind: "LATE_ARRIVAL" } },
      sentAt: "2026-10-03T00:00:00.000Z", lastSentAt: "2026-10-03",
    });
    expect(days["2026-10-02"]).toBe(before.days["2026-10-02"]);
    expect(JSON.stringify(days["2026-10-01"])).not.toMatch(/minute|reason|letter|SICK/);
    expect(before.days["2026-10-01"].details!.MZIQ).toEqual({ reason: "SICK", letterBrought: true });
  });

  it("moves details with their learner when codes grow, and drops them with the mark", () => {
    const learners = setup.learners.map((learner, i) => ({ ...learner, c: vectors.learnerCodes[i].code5 }));
    const renamed = learners[0].c;
    const refreshed = refreshRoster(phone(setup), { ...setup, rosterVersion: 4, learners });
    expect(refreshed.days["2026-10-01"].details![renamed]).toEqual({ kind: "CUTTING_CLASS", minute: 624 });
    expect(refreshed.days["2026-10-01"].details!.VEDR).toBeUndefined();
    const without = refreshRoster(phone(setup), { ...setup, rosterVersion: 4, learners: setup.learners.filter(learner => learner.c !== "VEDR") });
    expect(without.days["2026-10-01"].details!.VEDR).toBeUndefined();
    expect(without.days["2026-10-01"].marks.VEDR).toBeUndefined();
  });

  it("has a data format that 1.3.1 will not write over", () => {
    expect(dataFormat).toBe(3);
  });
});

describe("marking one learner", () => {
  it("starts an arrival time at the clock only for today and never guesses when a learner left", () => {
    expect(choose({}, "late", 491)).toEqual({ mark: "tardy", detail: { kind: "LATE_ARRIVAL", minute: 491 } });
    expect(choose({}, "late", undefined)).toEqual({ mark: "tardy", detail: { kind: "LATE_ARRIVAL" } });
    expect(choose({}, "left", 491)).toEqual({ mark: "tardy", detail: { kind: "CUTTING_CLASS" } });
  });

  it("drops details that no longer fit", () => {
    const absent = { mark: "absent" as const, detail: { reason: "FAMILY" as const, letterBrought: true as const } };
    expect(choose(absent, "absent", 1)).toBe(absent);
    expect(choose(absent, "present", 1)).toEqual({});
    expect(choose(absent, "left", 1)).toEqual({ mark: "tardy", detail: { kind: "CUTTING_CLASS" } });
    const late = { mark: "tardy" as const, detail: { kind: "LATE_ARRIVAL" as const, minute: 491 } };
    expect(choose(late, "left", 600)).toEqual({ mark: "tardy", detail: { kind: "CUTTING_CLASS" } });
    expect(choose(late, "absent", 600)).toEqual({ mark: "absent" });
  });

  it("shows an earlier Late as Late and gives it no time of its own", () => {
    const earlier = { mark: "tardy" as const };
    expect(choiceOf(earlier)).toBe("late");
    expect(entryText(earlier)).toBe("Late");
    expect(choose(earlier, "late", 600)).toEqual({ mark: "tardy", detail: { kind: "LATE_ARRIVAL" } });
  });

  it("uses the approved words and offers no free text", () => {
    expect(entryText({ mark: "tardy", detail: { kind: "CUTTING_CLASS", minute: 624 } })).toBe("Left class (cutting) · 10:24 AM");
    expect(entryText({ mark: "absent", detail: { reason: "WEATHER_TRANSPORT", letterBrought: true } })).toBe("Absent · Weather or transport · Letter");
    const absent = editorHtml("DEMO, Mika", { mark: "absent" }, false, true);
    for (const words of ["Excuse letter brought", "Sick", "Family matter", "School activity", "Weather or transport", "Other", "Left class (cutting)"]) {
      expect(absent).toContain(words);
    }
    for (const entry of [{ mark: "absent" as const }, { mark: "tardy" as const }, {}]) {
      expect(editorHtml("DEMO, Mika", entry, false, true)).not.toMatch(/<textarea|type="text"|type="file"/);
    }
    expect(editorHtml("DEMO, Mika", { mark: "absent" }, false, true)).not.toMatch(/>Excused</);
  });
});
