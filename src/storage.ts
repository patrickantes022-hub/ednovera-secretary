import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { rosterOn, type Setup, type AttendanceFile, type AnswerSession, type AnswerSheet, type SheetIdentity } from "./format";
import type { PhoneTest } from "./scores";
import type { ReviewItem } from "./answerReview";

export type Mark = "absent" | "tardy";
export type Day = { marks: Record<string, Mark>; sentAt: string | null; lastSentAt: string | null };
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
 */
export const dataFormat = 2;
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
    for (const [code, mark] of Object.entries(day.marks)) {
      const replacement = replacements.get(code);
      if (replacement && eligible.has(replacement)) marks[replacement] = mark;
    }
    days[date] = { ...day, marks };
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

export function makeAttendanceFile(current: PhoneClass, month: string): AttendanceFile {
  const days: AttendanceFile["days"] = [];
  for (const date of Object.keys(current.days).sort()) {
    const { sentAt, marks } = current.days[date];
    if (sentAt !== null || (month && !date.startsWith(month))) continue;
    const absent: string[] = [];
    const tardy: string[] = [];
    for (const { c } of rosterOn(current.setup.learners, date)) {
      if (marks[c] === "absent") absent.push(c);
      if (marks[c] === "tardy") tardy.push(c);
    }
    if (absent.length + tardy.length > 200) throw new Error("Too many marks for one day. Ask your teacher to review that day’s attendance in Ednovera.");
    days.push({ date, absent, tardy });
  }
  if (days.length > 400) throw new Error("Too many days for one file. Choose a month to send.");
  return { format: 1, rosterVersion: current.setup.rosterVersion, createdAt: new Date().toISOString(), days };
}
