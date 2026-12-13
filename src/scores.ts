import { rosterOn, type FileSubject, type Learner, type ScoresFile, type ScoresRequest, type Setup, type TestSubject } from "./format";
import type { PhoneClass } from "./storage";

// Form 14 test scores on the phone (FORMAT.md section 9). Everything here is pure: it takes the phone's class and returns the next one,
// so the rules (same class only, locked items, no score above the items, blank is never 0, what is sent) are testable without a screen.

export type SubjectEntry = {
  /** Total items typed by the secretary (never for a locked subject). */
  items: string | null;
  /** Learner code -> canonical score text. A learner who has no entry is not entered (never 0). */
  scores: Record<string, string>;
  /** The order in which the subject was first touched; the file lists subjects in this order. */
  order: number | null;
  /** Changed since the last send the teacher confirmed. */
  dirty: boolean;
};
export type PhoneTest = {
  eventId: number; title: string; date: string; rosterVersion: number;
  subjects: TestSubject[];
  entries: Record<string, SubjectEntry>;
  touches: number;
};

export const wrongClass = "This test code is for another class. Scan the test code for the class shown on Home.";
const MAX_ITEMS_X100 = 1_000_000;

export function emptyEntry(): SubjectEntry {
  return { items: null, scores: {}, order: null, dirty: false };
}

/** "17", "17.5", "17,5" -> hundredths; anything else (sign, third decimal, "17.", text) is not a score. */
export function parseX100(text: string): number | null {
  const match = /^(\d{1,6})(?:[.,](\d{1,2}))?$/.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number(((match[2] ?? "") + "00").slice(0, 2));
}

/** The canonical text Ednovera prints: 2000 is "20", 1750 is "17.5", 1725 is "17.25". */
export function formatX100(x100: number): string {
  const whole = Math.floor(x100 / 100);
  const fraction = x100 % 100;
  if (fraction === 0) return String(whole);
  return `${whole}.${fraction < 10 ? "0" + fraction : String(fraction).replace(/0$/, "")}`;
}

export function entryOf(test: PhoneTest, subject: number): SubjectEntry {
  return test.entries[String(subject)] ?? emptyEntry();
}

/** The total number of items in force: the teacher's when locked, else the secretary's own, else the one in the QR. */
export function itemsOf(test: PhoneTest, subject: TestSubject): string | null {
  if (subject.locked) return subject.items;
  return entryOf(test, subject.i).items ?? subject.items;
}

/** The learners to score: those on the roster on the test's date, in the class list's order (boys, then girls). */
export function testRoster(setup: Setup, test: PhoneTest): Learner[] {
  return rosterOn(setup.learners, test.date);
}

export function progress(setup: Setup, test: PhoneTest, subject: number) {
  const entry = entryOf(test, subject);
  const roster = testRoster(setup, test);
  return { entered: roster.filter(({ c }) => entry.scores[c] !== undefined).length, total: roster.length };
}

function isSendable(test: PhoneTest, subject: TestSubject) {
  const entry = test.entries[String(subject.i)];
  if (!entry?.dirty) return false;
  return (!subject.locked && entry.items !== null) || Object.keys(entry.scores).length > 0;
}

export function hasUnsent(test: PhoneTest) {
  return test.subjects.some(subject => isSendable(test, subject));
}

/**
 * A scanned test QR. It must be this class's (same link). A new test is added; the same test again replaces its subject list and
 * KEEPS every entered score and items.
 */
export function acceptRequest(current: PhoneClass, request: ScoresRequest): { next: PhoneClass; added: boolean; olderList: boolean } {
  if (request.linkId !== current.setup.linkId) throw new Error(wrongClass);
  const tests = { ...(current.tests ?? {}) };
  const key = String(request.eventId);
  const before = tests[key];
  tests[key] = {
    eventId: request.eventId, title: request.title, date: request.date, rosterVersion: request.rosterVersion,
    subjects: request.subjects, entries: before?.entries ?? {}, touches: before?.touches ?? 0,
  };
  return { next: { ...current, tests }, added: !before, olderList: request.rosterVersion > current.setup.rosterVersion };
}

export function removeTest(current: PhoneClass, eventId: number): PhoneClass {
  const tests = { ...(current.tests ?? {}) };
  delete tests[String(eventId)];
  return { ...current, tests };
}

function update(current: PhoneClass, test: PhoneTest, subject: number, change: (entry: SubjectEntry) => SubjectEntry): PhoneClass {
  const before = entryOf(test, subject);
  let entry = { ...change({ ...before, scores: { ...before.scores } }), dirty: true };
  let touches = test.touches;
  if (entry.order === null) entry = { ...entry, order: ++touches };
  const next: PhoneTest = { ...test, touches, entries: { ...test.entries, [String(subject)]: entry } };
  return { ...current, tests: { ...current.tests, [String(test.eventId)]: next } };
}

export type Change = { ok: true; next: PhoneClass } | { ok: false; message: string };

/** The secretary types the total number of items. Refused when locked, not a positive number, or below a score already entered. */
export function setItems(current: PhoneClass, test: PhoneTest, subjectId: number, text: string): Change {
  const subject = test.subjects.find(item => item.i === subjectId);
  if (!subject) return { ok: false, message: "That subject is no longer in the test on this phone. Ask your teacher to show the latest test code and scan it." };
  if (subject.locked) return { ok: false, message: "Your teacher locked Total items. Ask them to change it in Form 14 if it needs correcting." };
  const x100 = parseX100(text);
  if (x100 === null || x100 <= 0 || x100 > MAX_ITEMS_X100) {
    return { ok: false, message: "Total items is invalid. Enter a number from 0.01 to 10,000 with up to two decimal places." };
  }
  const highest = Math.max(0, ...Object.values(entryOf(test, subjectId).scores).map(score => parseX100(score) ?? 0));
  if (highest > x100) return { ok: false, message: "A saved score is higher than Total items. Increase Total items or correct the score first." };
  return { ok: true, next: update(current, test, subjectId, entry => ({ ...entry, items: formatX100(x100) })) };
}

/** One learner's score. An empty text clears it (never 0). A score above the items, or typed before the items are set, is refused. */
export function setScore(current: PhoneClass, test: PhoneTest, subjectId: number, code: string, text: string): Change {
  const subject = test.subjects.find(item => item.i === subjectId);
  if (!subject) return { ok: false, message: "That subject is no longer in the test on this phone. Ask your teacher to show the latest test code and scan it." };
  const clean = text.trim();
  if (clean === "") {
    if (entryOf(test, subjectId).scores[code] === undefined) return { ok: true, next: current };
    return { ok: true, next: update(current, test, subjectId, entry => { delete entry.scores[code]; return entry; }) };
  }
  const items = itemsOf(test, subject);
  if (items === null) return { ok: false, message: "Total items is blank. Enter it before entering scores." };
  const x100 = parseX100(clean);
  if (x100 === null) return { ok: false, message: "The score is not a valid number. Enter a non-negative number with up to two decimal places." };
  if (x100 > (parseX100(items) as number)) return { ok: false, message: `This score is above the ${items} total items. Enter a score from 0 to ${items}.` };
  const score = formatX100(x100);
  if (entryOf(test, subjectId).scores[code] === score) return { ok: true, next: current };
  return { ok: true, next: update(current, test, subjectId, entry => ({ ...entry, scores: { ...entry.scores, [code]: score } })) };
}

/**
 * The scores file: one per test, with every subject changed since the last confirmed send that has items or scores. Untouched
 * subjects and learners are absent; a blank is never sent. Subjects go in the order they were first touched, learners in the class
 * list's order. A locked subject never sends items.
 */
export function makeScoresFile(setup: Setup, test: PhoneTest, createdAt = new Date().toISOString()): ScoresFile {
  const order = new Map(setup.learners.map((learner, at) => [learner.c, at]));
  const subjects = test.subjects
    .filter(subject => isSendable(test, subject))
    .sort((a, b) => (entryOf(test, a.i).order ?? 0) - (entryOf(test, b.i).order ?? 0))
    .map((subject): FileSubject => {
      const entry = entryOf(test, subject.i);
      const scores = Object.entries(entry.scores)
        .sort(([a], [b]) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
        .slice(0, 500);
      return !subject.locked && entry.items !== null ? { i: subject.i, items: entry.items, scores } : { i: subject.i, scores };
    });
  return { format: 1, kind: "scores", rosterVersion: setup.rosterVersion, createdAt, eventId: test.eventId, subjects };
}

/** After the teacher confirmed receipt: the subjects that were in the file are no longer unsent. */
export function markSent(current: PhoneClass, eventId: number, subjectIds: number[]): PhoneClass {
  const test = current.tests?.[String(eventId)];
  if (!test) return current;
  const entries = { ...test.entries };
  for (const id of subjectIds) if (entries[String(id)]) entries[String(id)] = { ...entries[String(id)], dirty: false };
  return { ...current, tests: { ...current.tests, [String(eventId)]: { ...test, entries } } };
}
