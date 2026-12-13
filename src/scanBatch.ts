import type { AnswerDraft, AnswerTest, StoredSheet } from "./storage";

/** Removes captures from a test and keeps the others, saved and still to check, in their capture order. */
export function removeCaptures(test: AnswerTest, remove: (capture: StoredSheet | AnswerDraft) => boolean): AnswerTest {
  const pending = test.pending ?? [];
  const drafts = new Map(pending.map(draft => [draft.position, draft]));
  const captures: (StoredSheet | AnswerDraft)[] = [];
  let sheet = 0;
  for (let position = 0; position < test.sheets.length + pending.length; position++) {
    const capture = drafts.get(position) ?? test.sheets[sheet++];
    if (capture) captures.push(capture);
  }
  // Nothing may be lost if a saved position is ever out of step.
  captures.push(...test.sheets.slice(sheet), ...pending.filter(draft => !captures.includes(draft)));
  const kept = captures.filter(capture => !remove(capture));
  return {
    ...test,
    sheets: kept.filter((capture): capture is StoredSheet => !("items" in capture)),
    pending: kept.flatMap((capture, position) => "items" in capture ? [{ ...capture, position }] : []),
  };
}
