import type { AnswerLearner, AnswerSession, AnswerSheet, SheetIdentity } from "./format";
import type { SheetConfig, SheetVersion } from "./omr/layout";
import type { Answer, ItemResult, ReadResult, SheetQr } from "./omr/reader";

const paperSizes: Record<SheetVersion, string> = { 1: "full-page", 2: "4-per-page", 3: "2-per-page" };

export function differentTestMessage(session: AnswerSession, qr: SheetQr | null | undefined, known: readonly AnswerSession[]) {
  if (qr?.status !== "read" || qr.setId === session.set) return;
  const test = known.find(candidate => candidate.set === qr.setId && candidate.sheet === "PERSONAL"
    && candidate.learners.some(({ c }) => c === qr.code));
  return `This sheet belongs to a different test${test ? ` (${test.title})` : ""}. Open that test in Ednovera and scan its session code.`;
}

export function paperMismatchMessage(session: AnswerSession, config: SheetConfig) {
  const version = config.version ?? 1;
  if (session.paperVersion === undefined || session.paperVersion === version) return;
  const printed = version === 1 ? "full-page (older layout)" : paperSizes[version];
  return `This sheet is the ${printed} size, but the test is set to ${paperSizes[session.paperVersion]}. Set the paper size back in Ednovera, or reprint.`;
}

export function sheetMismatchMessage(session: AnswerSession, config: SheetConfig, qr?: SheetQr | null) {
  const older = config.version === undefined ? "This full-page sheet (older layout)" : "This sheet";
  if (config.items !== session.items) {
    const same = qr?.status === "read" && qr.setId === session.set && session.learners.some(({ c }) => c === qr.code);
    const current = same ? "the test now has" : "the open test has";
    return `${older} was printed for ${config.items} items, but ${current} ${session.items}. Change the test back to ${config.items} items in Ednovera and scan the session code again — or reprint the sheets.`;
  }
  if (config.kind !== session.sheet) {
    const kind = config.kind === "MASTER" ? "master" : "personalized";
    const expected = session.sheet === "MASTER" ? "master" : "personalized";
    return `${older} is a ${kind} sheet, but the open test uses ${expected} sheets. In Ednovera, select the matching sheet kind and scan the session code again, or reprint.`;
  }
  return `${older} has ${config.choices} choices per item, but the open test has ${session.choices}. In Ednovera, change the choices and scan the session code again, or reprint.`;
}

type IdentityReading = Pick<Extract<ReadResult, { ok: true }>, "qr" | "classNumber">;
type Match =
  | { kind: "matched"; learner: AnswerLearner }
  | { kind: "other-test" }
  | { kind: "choose"; message: string; unmatched?: SheetIdentity };

function classNumberMessage(reading: IdentityReading["classNumber"]) {
  if (reading?.disagreement) return "The class number changed between photos. Choose the learner manually or scan again.";
  if (!reading) return "The class number could not be read. Choose the learner manually.";
  const rows = ["hundreds", "tens", "ones"];
  const double = reading.digits.findIndex(digit => digit.issue === "double");
  if (double >= 0) return `Two bubbles in the ${rows[double]} row. Shade one bubble in each row or choose the learner.`;
  const unclear = reading.digits.findIndex(digit => digit.issue === "unclear");
  if (unclear >= 0) return `The mark in the ${rows[unclear]} row is unclear. Shade one bubble clearly or choose the learner.`;
  const completed = reading.digits.filter(digit => digit.digit !== null).length;
  if (completed === 1) return "Only one row is shaded — shade all three rows, for example 0 0 1.";
  if (completed === 2) return `The ${rows[reading.digits.findIndex(digit => digit.digit === null)]} row is blank. Shade all three rows, for example 0 0 1.`;
  if (completed === 3) return "The class number is 0 0 0. Shade the three digits of the learner’s class number.";
  return "The class number is blank. Shade all three rows, for example 0 0 1.";
}

export function matchLearner(session: AnswerSession, reading: IdentityReading, section?: string): Match {
  if (session.sheet === "PERSONAL") {
    const { qr } = reading;
    if (qr?.status !== "read") return {
      kind: "choose", message: qr?.message ?? "The learner QR could not be read. Choose the learner manually.",
    };
    if (qr.setId !== session.set) return { kind: "other-test" };
    const learner = session.learners.find(({ c }) => c === qr.code);
    return learner ? { kind: "matched", learner } : {
      kind: "choose", message: "This learner code is missing from the session. Choose the learner or send it unmatched.",
      unmatched: { c: qr.code },
    };
  }
  const number = reading.classNumber;
  if (!section || number?.confidence !== "sure" || number.number === null) {
    return { kind: "choose", message: classNumberMessage(number) };
  }
  const learner = session.learners.find(({ s, k }) => s === section && k === number.number);
  return learner ? { kind: "matched", learner } : {
    kind: "choose", message: `No learner has class number ${number.number} in this section. Choose the learner or send it unmatched.`,
    unmatched: { s: section, k: number.number },
  };
}

export function learnerIdentity(session: AnswerSession, { c, s, k }: AnswerLearner): SheetIdentity {
  return session.sheet === "MASTER" ? { s, k } : { c };
}

export function identityKey(identity: SheetIdentity) {
  return "c" in identity ? identity.c : `${identity.s}.${identity.k}`;
}

export function alreadyScanned(sheets: readonly AnswerSheet[], identity: SheetIdentity) {
  const key = identityKey(identity);
  return sheets.some(sheet => identityKey(sheet) === key);
}

export type ReviewItem = { answer: Answer; pending: boolean };

export function prepareReview(items: readonly ItemResult[]): ReviewItem[] {
  return items.map(({ answer, confidence }) => ({
    // An uncertain single mark starts blank until the reviewer chooses a letter.
    answer: confidence === "check" && answer !== "*" ? "-" : answer,
    pending: confidence === "check" || answer === "*",
  }));
}

export function resolveItem(item: ReviewItem, choice?: Answer) {
  if (!item.pending) return;
  item.answer = choice ?? item.answer;
  item.pending = false;
}

export function reviewedAnswers(items: readonly ReviewItem[]): string | undefined {
  if (items.some(item => item.pending)) return;
  return items.map(item => item.answer).join("");
}
