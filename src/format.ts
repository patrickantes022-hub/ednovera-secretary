import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { inflateSync } from "fflate";
import { dayOffset, validDate } from "./dates";
import type { SheetVersion } from "./omr/layout";

export type Learner = { c: string; n: string; s: "M" | "F" | ""; p: [string, string | null][] };
export type Setup = {
  v: 1; linkId: string; key: string; label: string; year: string; rosterVersion: number;
  learners: Learner[]; calendar: { start: string; days: number; bitmap: string };
  /** FORMAT.md section 11: present only when the teacher's Ednovera reads attendance file version 2. */
  attendanceFileMax?: 2;
};
export type TardyKind = "LATE_ARRIVAL" | "CUTTING_CLASS";
export const absenceReasons = [
  ["SICK", "Sick"], ["FAMILY", "Family matter"], ["SCHOOL_ACTIVITY", "School activity"],
  ["WEATHER_TRANSPORT", "Weather or transport"], ["OTHER", "Other"],
] as const;
export type AbsenceReason = typeof absenceReasons[number][0];
export type FileDay = {
  date: string; absent: string[]; tardy: string[];
  /** Version 2 only. */
  tardyDetails?: { c: string; kind: TardyKind; minute?: number }[];
  absenceSuggestions?: { c: string; reason?: AbsenceReason; letterBrought?: true }[];
};
export type AttendanceFile = { format: 1 | 2; rosterVersion: number; createdAt: string; days: FileDay[] };
// Form 14 test scores (FORMAT.md section 9).
export type TestSubject = { i: number; c: string; n: string; items: string | null; locked: boolean };
export type ScoresRequest = {
  v: 1; kind: "scores"; linkId: string; rosterVersion: number; eventId: number; title: string; date: string; subjects: TestSubject[];
};
export type FileSubject = { i: number; items?: string; scores: [string, string][] };
export type ScoresFile = {
  format: 1; kind: "scores"; rosterVersion: number; createdAt: string; eventId: number; subjects: FileSubject[];
};

export type AnswerSection = { i: string; l: string };
export type AnswerLearner = { c: string; n: string; s: string; k: number };
export type AnswerSession = {
  format: 1; kind: "answer-session"; set: number; title: string; items: number; choices: 4 | 5;
  sheet: "PERSONAL" | "MASTER"; key: string; sections: AnswerSection[]; learners: AnswerLearner[];
  paperVersion?: SheetVersion;
};
export type SheetIdentity = { c: string } | { s: string; k: number };
export type AnswerSheet = SheetIdentity & { a: string };
export type AnswersFile = { format: 1; kind: "answers"; set: number; sheets: AnswerSheet[] };
export const answerSheetLimit = 5000;

const invalidQr = "This class-list QR could not be read. Ask your teacher to open Secretary’s phone and show the class-list code again.";

const codePattern = /^[A-Z2-7]{4,8}$/;
const magic = utf8ToBytes("EDNATT1");
// Only an attendance file with details uses version 2; scores and answers keep version 1.
const attendanceMagic2 = utf8ToBytes("EDNATT2");
const decoder = new TextDecoder("utf-8", { fatal: true });

export function fromBase64Url(value: string) {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error(invalidQr);
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(invalidQr);
  return value as Record<string, unknown>;
}

function parseSetup(json: string): Setup {
  const setup = object(JSON.parse(json));
  if (setup.v !== 1) throw new Error("Update the app to use this newer class-list QR.");

  const { linkId, key, label, year, rosterVersion } = setup;
  if (typeof linkId !== "string" || !/^[a-f0-9]{16}$/.test(linkId)
    || typeof key !== "string" || key.length !== 43 || fromBase64Url(key).length !== 32
    || typeof label !== "string" || !label.trim() || typeof year !== "string" || !/^\d{4}-\d{4}$/.test(year)
    || typeof rosterVersion !== "number" || !Number.isSafeInteger(rosterVersion) || rosterVersion < 1
    || !Array.isArray(setup.learners)) throw new Error(invalidQr);

  const codes = new Set<string>();
  let codeLength: number | undefined;
  const learners = setup.learners.map((value): Learner => {
    const { c, n, s, p } = object(value);
    if (typeof c !== "string" || !codePattern.test(c) || codes.has(c)
      || (codeLength !== undefined && c.length !== codeLength)
      || typeof n !== "string" || (s !== "M" && s !== "F" && s !== "") || !Array.isArray(p)) {
      throw new Error(invalidQr);
    }
    codes.add(c);
    codeLength = c.length;
    const periods = p.map((range): [string, string | null] => {
      if (!Array.isArray(range) || range.length !== 2) throw new Error(invalidQr);
      const [start, end] = range;
      if (!validDate(start) || (end !== null && (!validDate(end) || end < start))) throw new Error(invalidQr);
      return [start, end];
    });
    return { c, n, s, p: periods };
  });

  const { start, days, bitmap } = object(setup.calendar);
  if (!validDate(start) || typeof days !== "number" || !Number.isSafeInteger(days) || days < 1
    || typeof bitmap !== "string" || fromBase64Url(bitmap).length !== Math.ceil(days / 8)
    || !validDate(new Date(Date.parse(start) + 86_400_000 * (days - 1)).toISOString().slice(0, 10))) {
    throw new Error(invalidQr);
  }

  // Reconstruct only the fields the phone is allowed to hold. Anything but exactly 2 means the basic file.
  return { v: 1, linkId, key, label, year, rosterVersion, learners, calendar: { start, days, bitmap },
    ...(setup.attendanceFileMax === 2 ? { attendanceFileMax: 2 as const } : {}) };
}


const invalidRequest = "This test QR could not be read. Ask your teacher to show it again.";

export type PartsResult = { n: number; total: number; count: number; restarted?: true; json?: string };

// Collects the parts of one QR set (any order, repeats ignored) and returns the inflated JSON text when it is complete.
class PartsReader {
  private setId?: string;
  private version?: string;
  private total = 0;
  private parts = new Map<number, Uint8Array>();

  constructor(private prefix: string, private invalid: string) {}

  get neededPart() {
    const [n] = this.missingParts;
    if (n !== undefined) return { n, total: this.total };
  }

  get missingParts() {
    return Array.from({ length: this.total }, (_, i) => i + 1).filter(n => !this.parts.has(n));
  }

  collect(text: string): PartsResult | undefined {
    const match = /^(EDN[A-Z]{3})([12])\.([a-f0-9]{8})\.([1-9]\d?)\.([1-9]\d?)\.([A-Za-z0-9_-]{1,900})$/.exec(text);
    if (!match || match[1] !== this.prefix) return;
    const [, , version, setId, part, count, data] = match;
    const n = Number(part);
    const total = Number(count);
    const legacy = version === "1";
    if (n > total || total > (legacy ? 6 : 64) || (!legacy && data.length > 128)) return;
    const other = this.setId !== undefined && (this.setId !== setId || this.total !== total || this.version !== version);
    if (!other && this.parts.has(n)) return;
    const bytes = fromBase64Url(data);
    // FORMAT.md 5.3: sets are never mixed. A new set replaces the one being collected.
    const restarted = other && this.parts.size < this.total;
    if (other) this.parts.clear();
    this.parts.set(n, bytes);
    this.setId = setId;
    this.version = version;
    this.total = total;
    const state = { n, total, count: this.parts.size, ...(restarted ? { restarted: true as const } : {}) };
    if (this.parts.size !== total) return state;

    const compressed = concatBytes(...Array.from({ length: total }, (_, i) => this.parts.get(i + 1)!));
    if (bytesToHex(sha256(compressed).subarray(0, 4)) !== setId) throw new Error(this.invalid);
    // Bound memory even when the camera sees a malformed or untrusted QR.
    const limit = 1024 * 1024;
    const inflated = inflateSync(compressed, { out: new Uint8Array(limit) });
    if (inflated.length === limit) throw new Error(this.invalid);
    return { ...state, json: decoder.decode(inflated) };
  }
}

export class SetupScanner {
  private reader = new PartsReader("EDNSET", invalidQr);

  get neededPart() { return this.reader.neededPart; }
  get missingParts() { return this.reader.missingParts; }

  read(text: string): (PartsResult & { setup?: Setup }) | undefined {
    const result = this.reader.collect(text);
    if (!result) return;
    return result.json === undefined ? result : { ...result, json: result.json, setup: parseSetup(result.json) };
  }
}

function parseRequest(json: string): ScoresRequest {
  const request = object(JSON.parse(json));
  if (request.v !== 1) throw new Error("Update the app to use this newer test-scores QR.");
  if (request.kind !== "scores") throw new Error(invalidRequest);
  const { linkId, rosterVersion, eventId, title, date } = request;
  if (typeof linkId !== "string" || !/^[a-f0-9]{16}$/.test(linkId)
    || typeof rosterVersion !== "number" || !Number.isSafeInteger(rosterVersion) || rosterVersion < 1
    || typeof eventId !== "number" || !Number.isSafeInteger(eventId) || eventId < 1
    || typeof title !== "string" || !title.trim() || title.length > 120 || !validDate(date)
    || !Array.isArray(request.subjects) || request.subjects.length > 40) throw new Error(invalidRequest);
  const ids = new Set<number>();
  const subjects = request.subjects.map((value): TestSubject => {
    const { i, c, n, items, locked } = object(value);
    if (typeof i !== "number" || !Number.isSafeInteger(i) || i < 1 || ids.has(i)
      || typeof c !== "string" || !c || typeof n !== "string" || !n
      || (items !== null && (typeof items !== "string" || !/^\d{1,6}(\.\d{1,2})?$/.test(items) || !(Number(items) > 0)))
      || typeof locked !== "boolean") throw new Error(invalidRequest);
    ids.add(i);
    return { i, c, n, items, locked };
  });
  // Reconstruct only the fields the phone is allowed to hold.
  return { v: 1, kind: "scores", linkId, rosterVersion, eventId, title, date, subjects };
}

// The parts of a Form 14 test QR (`EDNSCR1` or `EDNSCR2`), read like the setup QR.
export class RequestScanner {
  private reader = new PartsReader("EDNSCR", invalidRequest);

  get neededPart() { return this.reader.neededPart; }
  get missingParts() { return this.reader.missingParts; }

  read(text: string): (PartsResult & { request?: ScoresRequest }) | undefined {
    const result = this.reader.collect(text);
    if (!result) return;
    return result.json === undefined ? result : { ...result, json: result.json, request: parseRequest(result.json) };
  }
}


const invalidSession = "This answer-sheet session QR could not be read. Ask your teacher to open Scan with your phone and show it again.";
const sectionPattern = /^[A-Z2-7]{3,8}$/;

function integerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function parseAnswerSession(json: string): AnswerSession {
  const payload = object(JSON.parse(json));
  const { format, kind, set, title, items, choices, sheet, key, paperVersion } = payload;
  if (format !== 1 || kind !== "answer-session") throw new Error("Update the app to use this newer answer-sheet session QR.");
  if (!integerIn(set, 1, Number.MAX_SAFE_INTEGER) || typeof title !== "string" || !title.trim()
    || !integerIn(items, 1, 100) || (choices !== 4 && choices !== 5)
    || (sheet !== "PERSONAL" && sheet !== "MASTER")
    || typeof key !== "string" || key.length !== 43 || fromBase64Url(key).length !== 32
    || !Array.isArray(payload.sections) || !payload.sections.length || !Array.isArray(payload.learners)) {
    throw new Error(invalidSession);
  }
  const sectionCodes = new Set<string>();
  const sections = payload.sections.map((value): AnswerSection => {
    const { i, l } = object(value);
    if (typeof i !== "string" || !sectionPattern.test(i) || sectionCodes.has(i)
      || typeof l !== "string" || !l.trim()) throw new Error(invalidSession);
    sectionCodes.add(i);
    return { i, l };
  });
  const codes = new Set<string>();
  const numbers = new Set<string>();
  const learners = payload.learners.map((value): AnswerLearner => {
    const { c, n, s, k } = object(value);
    if (typeof c !== "string" || !codePattern.test(c) || codes.has(c) || typeof n !== "string" || !n.trim()
      || typeof s !== "string" || !sectionCodes.has(s) || !integerIn(k, 1, 999)
      || numbers.has(`${s}.${k}`)) throw new Error(invalidSession);
    codes.add(c);
    numbers.add(`${s}.${k}`);
    return { c, n, s, k };
  });
  // Reconstruct the allowed fields so extra QR fields can never reach phone storage.
  return { format, kind, set, title, items, choices, sheet, key, sections, learners,
    ...(paperVersion === 1 || paperVersion === 2 || paperVersion === 3 ? { paperVersion } : {}),
  };
}

export class AnswerSessionScanner {
  private reader = new PartsReader("EDNANS", invalidSession);

  get neededPart() { return this.reader.neededPart; }
  get missingParts() { return this.reader.missingParts; }

  read(text: string): (PartsResult & { session?: AnswerSession }) | undefined {
    const result = this.reader.collect(text);
    if (!result) return;
    return result.json === undefined ? result : { ...result, session: parseAnswerSession(result.json) };
  }
}

export function rosterOn(learners: readonly Learner[], date: string) {
  return learners.filter(learner => learner.p.some(([start, end]) => start <= date && (end === null || date <= end)));
}

export function isClassDay(calendar: Setup["calendar"], date: string) {
  const offset = dayOffset(calendar.start, date);
  if (!Number.isInteger(offset) || offset < 0 || offset >= calendar.days) return false;
  return Boolean(fromBase64Url(calendar.bitmap)[offset >> 3] & (1 << (offset % 8)));
}

export function fileKey(linkKey: Uint8Array) {
  return hkdf(sha256, linkKey, undefined, utf8ToBytes("ednovera-secretary-file-v1"), 32);
}

function header(linkId: string, version: Uint8Array = magic) {
  if (!/^[a-f0-9]{16}$/.test(linkId)) throw new Error("This class link is invalid.");
  return concatBytes(version, hexToBytes(linkId));
}

const isVersion2 = (bytes: Uint8Array) => attendanceMagic2.every((value, i) => bytes[i] === value);

export function encryptFile(link: Pick<Setup, "linkId" | "key">, file: AttendanceFile | ScoresFile, nonce = crypto.getRandomValues(new Uint8Array(24))) {
  // The magic is part of the authenticated data, so a file cannot be relabelled from one version to the other.
  return encryptEnvelope(header(link.linkId, file.format === 2 ? attendanceMagic2 : magic), fileKey(fromBase64Url(link.key)), JSON.stringify(file), nonce);
}

function encryptEnvelope(aad: Uint8Array, key: Uint8Array, text: string, nonce: Uint8Array) {
  const ciphertext = xchacha20poly1305(key, nonce, aad).encrypt(utf8ToBytes(text));
  return concatBytes(aad, nonce, ciphertext);
}

function envelopeText(first: string, bytes: Uint8Array) {
  const lines = [first];
  // 57 bytes encode to 76 base64 characters, with padding only on the final line.
  for (let offset = 0; offset < bytes.length; offset += 57) {
    lines.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 57))));
  }
  lines.push("END");
  return lines.join("\n");
}

export function attendanceText(bytes: Uint8Array) {
  return envelopeText(`EDNOVERA SECRETARY ATTENDANCE v${isVersion2(bytes) ? 2 : 1} - open this file in Ednovera (Attendance > Import secretary's attendance)`, bytes);
}

export function scoresText(bytes: Uint8Array) {
  return envelopeText("EDNOVERA SECRETARY SCORES v1 - open this file in Ednovera (Form 14 > Import secretary's scores)", bytes);
}

export function decryptFile(link: Pick<Setup, "linkId" | "key">, bytes: Uint8Array) {
  const aad = header(link.linkId, isVersion2(bytes) ? attendanceMagic2 : magic);
  return decryptEnvelope(aad, fileKey(fromBase64Url(link.key)), bytes, "Invalid attendance file.");
}

function decryptEnvelope(aad: Uint8Array, key: Uint8Array, bytes: Uint8Array, invalid: string) {
  if (bytes.length < 55 || !aad.every((value, i) => bytes[i] === value)) throw new Error(invalid);
  const cipher = xchacha20poly1305(key, bytes.subarray(15, 39), aad);
  return decoder.decode(cipher.decrypt(bytes.subarray(39)));
}

function answersHeader(set: number) {
  if (!integerIn(set, 1, Number.MAX_SAFE_INTEGER)) throw new Error("This answer set is invalid.");
  const id = new Uint8Array(8);
  new DataView(id.buffer).setBigUint64(0, BigInt(set));
  return concatBytes(magic, id);
}

export function answersFileKey(setKey: Uint8Array) {
  return hkdf(sha256, setKey, undefined, utf8ToBytes("ednovera-answers-file-v1"), 32);
}

export function encryptAnswers(session: AnswerSession, sheets: readonly AnswerSheet[], nonce = crypto.getRandomValues(new Uint8Array(24))) {
  const invalid = "These scans could not be made into an answers file.";
  if (sheets.length > answerSheetLimit) throw new Error(invalid);
  const answers = new RegExp(`^[A-${session.choices === 4 ? "D" : "E"}*-]{${session.items}}$`);
  const rows = sheets.map((sheet): AnswerSheet => {
    const { a } = sheet;
    if (a.length !== session.items || !answers.test(a)) throw new Error(invalid);
    if (session.sheet === "PERSONAL" && "c" in sheet && !("s" in sheet) && !("k" in sheet) && codePattern.test(sheet.c)) {
      return { c: sheet.c, a };
    }
    if (session.sheet === "MASTER" && !("c" in sheet) && sectionPattern.test(sheet.s) && integerIn(sheet.k, 1, 999)) {
      return { s: sheet.s, k: sheet.k, a };
    }
    throw new Error(invalid);
  });
  const file: AnswersFile = { format: 1, kind: "answers", set: session.set, sheets: rows };
  return encryptEnvelope(answersHeader(session.set), answersFileKey(fromBase64Url(session.key)), JSON.stringify(file), nonce);
}

export function decryptAnswers(session: Pick<AnswerSession, "set" | "key">, bytes: Uint8Array) {
  return decryptEnvelope(answersHeader(session.set), answersFileKey(fromBase64Url(session.key)), bytes, "Invalid answers file.");
}

export function answersText(bytes: Uint8Array) {
  return envelopeText("EDNOVERA ANSWERS v1 - open this file in Ednovera (Answer sheets > Import scanned answers)", bytes) + "\n";
}
