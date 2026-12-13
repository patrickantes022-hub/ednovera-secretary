import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { deflateSync } from "fflate";
import jsQR from "jsqr";
import { attendanceText, fromBase64Url, decryptFile, encryptFile, fileKey, isClassDay, rosterOn, SetupScanner } from "../../src/format";
import { refreshRoster, sameRosterContent, makeAttendanceFile, type PhoneClass } from "../../src/storage";
import vectors from "../../format/TEST_VECTORS.json";
import { qrImage } from "../qr-image";

const setup = new SetupScanner().read(vectors.setup.parts[0])!.setup!;

describe("setup QR", () => {
  it.each([vectors.setup, vectors.setupMultiPart])("inflates the exact Rust payload in reverse order", ({ parts, json }) => {
    const scanner = new SetupScanner();
    const [first, ...remaining] = [...parts].reverse();
    const progress = scanner.read(first);
    expect(progress?.count).toBe(1);
    expect(scanner.read(first)).toBeUndefined();
    let result = progress;
    for (const part of remaining) result = scanner.read(part);
    expect(result?.json).toBe(json);
    expect(result?.setup).toEqual(JSON.parse(json));
  });

  it("checks the set digest and refuses versions it cannot read", () => {
    const invalidDigest = vectors.setup.parts[0].replace(/^EDNSET1\.[a-f0-9]{8}/, "EDNSET1.ffffffff");
    expect(() => new SetupScanner().read(invalidDigest)).toThrow(/could not be read/);
    const bytes = deflateSync(new TextEncoder().encode(JSON.stringify({ ...setup, v: 2 })));
    const part = `EDNSET1.${bytesToHex(sha256(bytes).slice(0, 4))}.1.1.${Buffer.from(bytes).toString("base64url")}`;
    expect(() => new SetupScanner().read(part)).toThrow(/Update the app/);
  });

  it.each([...vectors.setup.parts, ...vectors.setupMultiPart.parts].map((part, index) => [index + 1, part] as const))(
    "decodes independently rendered vector image %i",
    (_index, text) => {
      const { pixels, width } = qrImage(text);
      expect(jsQR(pixels, width, width, { inversionAttempts: "dontInvert" })?.data).toBe(text);
    },
  );
});

describe("roster and calendar", () => {
  it.each([
    ["2026-08-14", "CP67", true], ["2026-08-15", "CP67", false], ["2026-09-01", "CP67", true],
    ["2026-09-30", "GY4B", true], ["2026-10-01", "GY4B", false],
    ["2026-10-04", "PUBY", false], ["2026-10-05", "PUBY", true],
  ])("shows %s for the given period", (date, code, expected) => {
    expect(rosterOn(setup.learners, date).some(row => row.c === code)).toBe(expected);
  });

  it("reads the least significant bit first and respects calendar bounds", () => {
    expect(isClassDay(setup.calendar, "2026-05-31")).toBe(false);
    expect(isClassDay(setup.calendar, "2026-06-01")).toBe(true);
    expect(isClassDay(setup.calendar, "2026-06-06")).toBe(false);
    expect(isClassDay(setup.calendar, "2026-08-01")).toBe(false);
  });

  it("refreshes a changed same-version roster and retains marks", () => {
    const state: PhoneClass = {
      setup, pin: { salt: "", hash: "" }, revision: "test",
      days: { "2026-06-01": { marks: { VEDR: "absent" }, sentAt: null, lastSentAt: null } },
    };
    const updated = { ...setup, learners: [...setup.learners, { c: "AAAA", n: "New Learner", s: "M" as const, p: [["2026-06-01", null] as [string, null]] }] };
    expect(updated.rosterVersion).toBe(setup.rosterVersion);
    expect(sameRosterContent(setup, updated)).toBe(false);
    const refreshed = refreshRoster(state, updated);
    expect(refreshed.setup.learners).toHaveLength(setup.learners.length + 1);
    expect(refreshed.days).toEqual(state.days);
    expect(sameRosterContent(setup, structuredClone(setup))).toBe(true);
  });

  it("carries forward touched days and remaps only codes valid on those dates", () => {
    const state: PhoneClass = {
      setup, pin: { salt: "", hash: "" }, revision: "test",
      days: {
        "2026-09-29": { marks: { VEDR: "absent", GY4B: "tardy" }, sentAt: null, lastSentAt: null },
        "2026-10-01": { marks: { GY4B: "absent" }, sentAt: null, lastSentAt: null },
        "2026-10-02": { marks: {}, sentAt: "2026-10-03", lastSentAt: "2026-10-03" },
      },
    };
    const learners = setup.learners.map((learner, i) => ({ ...learner, c: vectors.learnerCodes[i].code5 }));
    const refreshed = refreshRoster(state, { ...setup, rosterVersion: 4, learners });
    const exported = makeAttendanceFile(refreshed, "");
    expect(exported.days).toEqual([
      { date: "2026-09-29", absent: [learners[0].c], tardy: [learners[8].c] },
      { date: "2026-10-01", absent: [], tardy: [] },
    ]);
  });
});

describe("encrypted attendance", () => {
  const { nonceHex, fileHex, plaintext } = vectors.attendanceFile;
  const bytes = hexToBytes(fileHex);

  it("derives the exact Rust file key and encrypts byte for byte", () => {
    expect(bytesToHex(fileKey(fromBase64Url(setup.key)))).toBe(vectors.link.fileKeyHex);
    expect(bytesToHex(encryptFile(setup, JSON.parse(plaintext), hexToBytes(nonceHex)))).toBe(fileHex);
  });

  it("wraps the encrypted bytes in the exact Rust text envelope", () => {
    expect(attendanceText(bytes)).toBe(vectors.attendanceFile.fileText);
  });

  it("decrypts the vector to the exact plaintext", () => {
    expect(decryptFile(setup, bytes)).toBe(plaintext);
  });

  it.each([0, 7, 15, 39, bytes.length - 1])("refuses tampering at byte %i", offset => {
    const changed = bytes.slice();
    changed[offset] ^= 1;
    expect(() => decryptFile(setup, changed)).toThrow();
  });
});
