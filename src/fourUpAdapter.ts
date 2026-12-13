import type { AnswerLearner, AnswerSession, AnswerSheet } from "./format";

export type PilotMark = "A" | "B" | "C" | "D" | "Skipped" | "Double" | "Unclear";
export type ConfirmedMark = "A" | "B" | "C" | "D" | "-" | "*";
export const isFourUpSession = (s: AnswerSession) =>
  s.sheet === "MASTER" && s.choices === 4 && Number.isInteger(s.items) && s.items >= 1 && s.items <= 60;
const valid = new Set<PilotMark>(["A","B","C","D","Skipped","Double","Unclear"]);
const final = /^[A-D*-]$/;

export function assessmentMarks(session: AnswerSession, frames: readonly (readonly PilotMark[])[], settled: readonly PilotMark[]) {
  if (!isFourUpSession(session) || frames.length < 2 || [settled,...frames].some(r => r.length !== 60 || !r.every(m => valid.has(m)))) {
    throw new Error("This scan did not read a complete 60-item four-up sheet. No answers were saved.");
  }
  // A single visible mark or unreadable bubble is enough to refuse. Never silently trim evidence of an extra mark.
  for(let i=session.items;i<60;i++) {
    if(settled[i] !== "Skipped" || frames.some(r => r[i] !== "Skipped")) {
      throw new Error("This assessment has "+session.items+" items. Item "+(i+1)+" is marked or could not be verified blank. Check the paper or open the correct assessment.");
    }
  }
  return settled.slice(0,session.items);
}

export function fourUpLearner(session: AnswerSession, section: string, number: string | undefined) {
  if (!session.sections.some(s => s.i === section) || !number || !/^\d{3}$/.test(number) || number==="000") return;
  const matches=session.learners.filter(l=>l.s===section&&l.k===Number(number));
  return matches.length===1 ? matches[0] : undefined;
}
export function fourUpRow(session: AnswerSession, section: string, learner: AnswerLearner,
  answers: readonly (ConfirmedMark | undefined)[]): AnswerSheet | undefined {
  if (!isFourUpSession(session) || !session.sections.some(s=>s.i===section) || learner.s!==section ||
      !session.learners.some(l=>l.c===learner.c&&l.s===section&&l.k===learner.k) ||
      answers.length!==session.items || Array.from(answers).some(a=>typeof a!=="string"||!final.test(a))) return;
  return { s: section, k: learner.k, a: answers.join("") };
}
