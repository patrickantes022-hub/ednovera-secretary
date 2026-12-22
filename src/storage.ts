import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { rosterOn, type Setup, type AttendanceFile, type AbsenceReason, type AnswerSession, type AnswerSheet, type FileDay, type SheetIdentity, type TardyKind } from "./format";
import type { PhoneTest } from "./scores";
import type { ReviewItem } from "./answerReview";

export type Mark = "absent" | "tardy";
/** The optional part of a mark: a tardy's kind and wall-clock minute, or what the secretary noticed about an absence. */
export type MarkDetail = { kind?: TardyKind; minute?: number; reason?: AbsenceReason; letterBrought?: true };
export type Day = { marks: Record<string, Mark>; details?: Record<string, MarkDetail>; sentAt: string | null; lastSentAt: string | null };
export type Pin = { salt: string; hash: string };
export type PhoneClass = {
  setup: Setup; pin: Pin; days: Record<string, Day>; revision: string;
  /** Form 14 tests (v1.9), by event id. Absent on a phone that has never scanned a test QR. */
  tests?: Record<string, PhoneTest>;
};

export type AnswerDraft = {
  id: string;
  position: number;
  identity?: SheetIdentity;
  section?: string;
  reason?: string;
  unmatched?: SheetIdentity;
  cameraApp?: true;
  items: ReviewItem[];
  crops: Record<number, Blob>;
};
/** A confirmed scan. The id stays on the phone and is how a sent scan is told from one that was not sent. */
export type StoredSheet = AnswerSheet & { id: string };
export type AnswerTest = { session: AnswerSession; sheets: StoredSheet[]; pending?: AnswerDraft[] };
export type PhoneAnswers = { pin: Pin; tests: Record<number, AnswerTest>; revision: string; reviewImmediately?: boolean };

const iterations = 600_000;
const classKey = "class";
const answersKey = "answer-tests";
export const dbName = "ednovera-secretary:" + import.meta.env.BASE_URL;
/**
 * The format of the saved records. Raise it with every change that older code must not write over.
 * 2 (Secretary 1.3.1): every saved scan has an id.
 * 3 (Secretary 1.4.0): a day may hold mark details, which 1.3.1 would drop when it saved the day.
 */
export const dataFormat = 3;
const formatKey = "data-format";
const ownerKey = "tab-owner";
const tabId = crypto.randomUUID();

async function pinHash(pin: string, salt: Uint8Array) {
  return pbkdf2Async(sha256, pin, salt, { c: iterations, dkLen: 32 });
}

export async function makePin(pin: string): Promise<Pin> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { salt: bytesToHex(salt), hash: bytesToHex(await pinHash(pin, salt)) };
}

export async function matchesPin(pin: string, stored: Pin) {
  const actual = await pinHash(pin, hexToBytes(stored.salt));
  const expected = hexToBytes(stored.hash);
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= actual[i] ^ expected[i];
  return mismatch === 0;
}

/** A newer Ednovera has saved data in this phone's database. This tab must not write. */
export class NewerData extends Error {}
/** Another tab has taken over. This tab must not write. */
export class OtherTab extends Error {}

export type StorageEvents = {
  /** A newer version owns the data. */
  updated: () => void;
  /** Another tab owns the data. */
  replaced: () => void;
  /** An older tab still has the database open, so it cannot be brought up to date yet. */
  blocked: () => void;
};

let events: StorageEvents | undefined;

export function openStorage(listeners: StorageEvents): Promise<IDBDatabase> {
  events = listeners;
  return new Promise((resolve, reject) => {
    // Database version 2 also locks out tabs running 1.3.0 or older, which never check the data format.
    const request = indexedDB.open(dbName, dataFormat);
    request.onupgradeneeded = change => {
      if (change.oldVersion < 1) request.result.createObjectStore("phone");
      const store = request.transaction!.objectStore("phone");
      store.put(dataFormat, formatKey);
      if (change.oldVersion !== 1) return;
      const saved = store.get(answersKey);
      saved.onsuccess = () => {
        const answers: PhoneAnswers | undefined = saved.result;
        if (answers) store.put(withSheetIds(answers), answersKey);
      };
    };
    request.onblocked = () => events?.blocked();
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        events?.updated();
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error?.name === "VersionError" ? new NewerData() : request.error);
  });
}

export function withSheetIds(answers: PhoneAnswers): PhoneAnswers {
  return { ...answers, tests: Object.fromEntries(Object.entries(answers.tests).map(([set, test]) =>
    [set, { ...test, sheets: test.sheets.map(sheet => ({ ...sheet, id: sheet.id ?? crypto.randomUUID() })) }])) };
}

/** Makes this tab the only one whose writes are accepted. */
export function claimStorage(db: IDBDatabase): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("phone", "readwrite");
    const store = transaction.objectStore("phone");
    let newer = false;
    const format = store.get(formatKey);
    format.onsuccess = () => {
      newer = format.result > dataFormat;
      if (!newer) store.put(tabId, ownerKey);
    };
    transaction.oncomplete = () => newer ? reject(new NewerData()) : resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export function samePin(a: Pin | undefined, b: Pin | undefined): boolean {
  return !!a && !!b && a.salt === b.salt && a.hash === b.hash;
}

/** Update only the class PIN and any answer PIN shared with it, in one guarded write. */
export function resetClassPin(db: IDBDatabase, expected: PhoneClass, pin: Pin, active: () => boolean): Promise<PhoneClass> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("phone", "readwrite");
    const store = transaction.objectStore("phone");
    const format = store.get(formatKey);
    const owner = store.get(ownerKey);
    const attendance = store.get(classKey);
    const answers = store.get(answersKey);
    let refused: Error | undefined;
    let next: PhoneClass;
    answers.onsuccess = () => {
      const saved: PhoneClass | undefined = attendance.result;
      const answer: PhoneAnswers | undefined = answers.result;
      refused = format.result > dataFormat ? new NewerData()
        : owner.result !== tabId ? new OtherTab()
        : !active() || !saved || saved.revision !== expected.revision || saved.setup.linkId !== expected.setup.linkId ? new StaleClass() : undefined;
      if (refused || !saved) return transaction.abort();
      next = { ...saved, pin, revision: crypto.randomUUID() };
      store.put(next, classKey);
      if (answer && samePin(answer.pin, saved.pin)) {
        store.put({ ...answer, pin, revision: crypto.randomUUID() }, answersKey);
      }
    };
    transaction.oncomplete = () => resolve(next);
    transaction.onabort = () => {
      if (refused instanceof NewerData) events?.updated();
      if (refused instanceof OtherTab) events?.replaced();
      reject(refused ?? transaction.error);
    };
  });
}

export function readClass(db: IDBDatabase): Promise<PhoneClass | undefined> {
  return readPhoneRecord(db, classKey);
}

export function readAnswers(db: IDBDatabase): Promise<PhoneAnswers | undefined> {
  return readPhoneRecord(db, answersKey);
}

function readPhoneRecord<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const store = db.transaction("phone").objectStore("phone");
    const format = store.get(formatKey);
    const request = store.get(key);
    request.onsuccess = () => {
      if (!(format.result > dataFormat)) return resolve(request.result);
      events?.updated();
      reject(new NewerData());
    };
    request.onerror = () => reject(request.error);
  });
}

export class StaleClass extends Error {}

export function writeClass(db: IDBDatabase, expected: PhoneClass | undefined, next: PhoneClass | undefined): Promise<void> {
  return writePhoneRecord(db, classKey, expected, next);
}

export function writeAnswers(db: IDBDatabase, expected: PhoneAnswers | undefined, next: PhoneAnswers | undefined): Promise<void> {
  return writePhoneRecord(db, answersKey, expected, next);
}

// Check the data format, the owning tab and the revision, then write, all in one transaction.
function writePhoneRecord(db: IDBDatabase, key: string, expected: { revision: string } | undefined, next: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("phone", "readwrite");
    const store = transaction.objectStore("phone");
    let refused: Error | undefined;
    const format = store.get(formatKey);
    const owner = store.get(ownerKey);
    const request = store.get(key);
    request.onsuccess = () => {
      refused = format.result > dataFormat ? new NewerData()
        : owner.result !== tabId ? new OtherTab()
        : request.result?.revision !== expected?.revision ? new StaleClass() : undefined;
      if (refused) {
        transaction.abort();
      } else if (next) {
        store.put(next, key);
      } else {
        store.delete(key);
      }
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => {
      if (refused instanceof NewerData) events?.updated();
      if (refused instanceof OtherTab) events?.replaced();
      reject(refused ?? transaction.error);
    };
  });
}

/** A failed save in plain words: what happened, why, and what to do next. */
export function saveProblem(what: string, error: unknown, next: string) {
  const full = error instanceof Error || error instanceof DOMException ? error.name === "QuotaExceededError" : false;
  return full ? `${what} because the phone’s storage is full. Free some space on the phone, then ${next}.`
    : `${what} because the browser did not accept the write to its storage. Check that this browser allows site storage, then ${next}.`;
}

export function sameRosterContent(a: Setup, b: Setup): boolean {
  return JSON.stringify(a.learners) === JSON.stringify(b.learners)
    && JSON.stringify(a.calendar) === JSON.stringify(b.calendar);
}

export function refreshRoster(current: PhoneClass, setup: Setup): PhoneClass {
  const exact = new Set(setup.learners.map(learner => learner.c));
  const replacements = new Map<string, string>();
  for (const { c } of current.setup.learners) {
    if (exact.has(c)) {
      replacements.set(c, c);
    } else {
      const matches = setup.learners.filter(learner => learner.c.startsWith(c));
      if (matches.length === 1) replacements.set(c, matches[0].c);
    }
  }
  const days: PhoneClass["days"] = {};
  for (const [date, day] of Object.entries(current.days)) {
    const eligible = new Set(rosterOn(setup.learners, date).map(learner => learner.c));
    const marks: Day["marks"] = {};
    const details: NonNullable<Day["details"]> = {};
    for (const [code, mark] of Object.entries(day.marks)) {
      const replacement = replacements.get(code);
      if (replacement && eligible.has(replacement)) {
        marks[replacement] = mark;
        const detail = day.details?.[code];
        if (detail) details[replacement] = detail;
      }
    }
    days[date] = { ...day, marks, ...(day.details ? { details } : {}) };
  }
  // Entered test scores follow their learner to the new (longer) code in the same way.
  let tests = current.tests;
  if (tests) {
    tests = Object.fromEntries(Object.entries(tests).map(([key, test]) => [key, {
      ...test,
      entries: Object.fromEntries(Object.entries(test.entries).map(([subject, entry]) => {
        const scores: Record<string, string> = {};
        for (const [code, score] of Object.entries(entry.scores)) {
          const replacement = replacements.get(code);
          if (replacement) scores[replacement] = score;
        }
        return [subject, { ...entry, scores }];
      })),
    }]));
  }
  return { ...current, setup, days, ...(tests ? { tests } : {}) };
}

// A little under the desktop's 2 MB limit once the file is encrypted and written as text.
const fileTextLimit = 1_400_000;

/** The days that a send for `month` ("" = all) would put in the file. */
function unsentDates(current: PhoneClass, month: string) {
  return Object.keys(current.days).sort()
    .filter(date => current.days[date].sentAt === null && (!month || date.startsWith(month)));
}

export function makeAttendanceFile(current: PhoneClass, month: string): AttendanceFile {
  // Details travel only when the scanned class code says the teacher's Ednovera reads them.
  const detailed = current.setup.attendanceFileMax === 2;
  const days: AttendanceFile["days"] = [];
  for (const date of unsentDates(current, month)) {
    const { marks, details } = current.days[date];
    const day: FileDay = { date, absent: [], tardy: [] };
    const tardyDetails: NonNullable<FileDay["tardyDetails"]> = [];
    const absenceSuggestions: NonNullable<FileDay["absenceSuggestions"]> = [];
    for (const { c } of rosterOn(current.setup.learners, date)) {
      const { kind, minute, reason, letterBrought } = details?.[c] ?? {};
      if (marks[c] === "absent") {
        day.absent.push(c);
        if (reason || letterBrought) absenceSuggestions.push({ c, ...(reason ? { reason } : {}), ...(letterBrought ? { letterBrought } : {}) });
      }
      // A learner who left class is always in the tardy list, in both versions, so they can never read as present.
      if (marks[c] === "tardy") {
        day.tardy.push(c);
        if (kind) tardyDetails.push({ c, kind, ...(minute === undefined ? {} : { minute }) });
      }
    }
    if (day.absent.length + day.tardy.length > 200) throw new Error("Too many marks for one day. Ask your teacher to review that day’s attendance in Ednovera.");
    if (detailed && tardyDetails.length) day.tardyDetails = tardyDetails;
    if (detailed && absenceSuggestions.length) day.absenceSuggestions = absenceSuggestions;
    days.push(day);
  }
  if (days.length > 400) throw new Error("Too many days for one file. Choose a month to send.");
  const file: AttendanceFile = { format: detailed ? 2 : 1, rosterVersion: current.setup.rosterVersion, createdAt: new Date().toISOString(), days };
  if (JSON.stringify(file).length > fileTextLimit) throw new Error("Too many days for one file. Choose a month to send.");
  return file;
}

export type LostDetail = { date: string; code: string };
export type BasicLosses = { late: LostDetail[]; left: LostDetail[]; absent: LostDetail[] };

/** What a basic (version 1) file would leave out for `month`. All empty when the file carries details. */
export function basicLosses(current: PhoneClass, month: string): BasicLosses {
  const losses: BasicLosses = { late: [], left: [], absent: [] };
  if (current.setup.attendanceFileMax === 2) return losses;
  for (const date of unsentDates(current, month)) {
    const { marks, details } = current.days[date];
    for (const { c } of rosterOn(current.setup.learners, date)) {
      const detail = details?.[c];
      if (!detail) continue;
      const lost = { date, code: c };
      if (marks[c] === "tardy" && detail.kind === "CUTTING_CLASS") losses.left.push(lost);
      else if (marks[c] === "tardy" && detail.minute !== undefined) losses.late.push(lost);
      else if (marks[c] === "absent" && (detail.reason || detail.letterBrought)) losses.absent.push(lost);
    }
  }
  return losses;
}

/**
 * The days as kept after the teacher confirms receipt: times, reasons and letter ticks are removed. Whether a
 * learner arrived late or left class stays with the mark itself, as the marks do.
 */
export function sentDays(days: PhoneClass["days"], dates: readonly string[], sentAt: string, lastSentAt: string): PhoneClass["days"] {
  const next = { ...days };
  for (const date of dates) {
    const { details, ...day } = next[date];
    const kinds = Object.entries(details ?? {}).flatMap(([code, { kind }]) => (kind ? [[code, { kind }] as const] : []));
    next[date] = { ...day, ...(kinds.length ? { details: Object.fromEntries(kinds) } : {}), sentAt, lastSentAt };
  }
  return next;
}
