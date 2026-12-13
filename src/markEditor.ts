// One learner's mark on the day screen: what each button means, how it reads, and the editor's markup.
// Nothing here can hold free text: a time and fixed choices are all the phone records.
import { absenceReasons } from "./format";
import type { Mark, MarkDetail } from "./storage";
import { escape } from "./view";

export type Entry = { mark?: Mark; detail?: MarkDetail };
export type Choice = "present" | "absent" | "late" | "left";

const choices: [Choice, string][] = [["present", "Present"], ["absent", "Absent"], ["late", "Late"], ["left", "Left class (cutting)"]];

// A tardy saved by an earlier version has no kind. It was entered as "Late" and reads that way.
export function choiceOf({ mark, detail }: Entry): Choice {
  return !mark ? "present" : mark === "absent" ? "absent" : detail?.kind === "CUTTING_CLASS" ? "left" : "late";
}

export function sameEntry(a: Entry, b: Entry) {
  return a.mark === b.mark && a.detail?.kind === b.detail?.kind && a.detail?.minute === b.detail?.minute
    && a.detail?.reason === b.detail?.reason && a.detail?.letterBrought === b.detail?.letterBrought;
}

/** Keeps only what is there, so an unused detail is never stored. */
export function withDetail(mark: Mark | undefined, detail: MarkDetail): Entry {
  const kept = Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== undefined)) as MarkDetail;
  return { ...(mark ? { mark } : {}), ...(Object.keys(kept).length ? { detail: kept } : {}) };
}

/**
 * The entry after tapping a mark button. Details that no longer fit are dropped. An arrival time starts at the
 * phone's clock only for today; the time a learner left is never guessed.
 */
export function choose(entry: Entry, choice: Choice, nowMinute: number | undefined): Entry {
  if (choice === "present") return {};
  if (choice === "absent") return entry.mark === "absent" ? entry : { mark: "absent" };
  const kind = choice === "late" ? "LATE_ARRIVAL" : "CUTTING_CLASS";
  if (entry.mark === "tardy" && entry.detail?.kind === kind) return entry;
  // An earlier "Late" without a kind keeps its mark; today's clock says nothing about when that learner arrived.
  const fresh = entry.mark !== "tardy" || entry.detail?.kind !== undefined;
  return withDetail("tardy", { kind, minute: kind === "LATE_ARRIVAL" && fresh ? nowMinute : undefined });
}

export function clockText(minute: number) {
  const hour = Math.floor(minute / 60);
  return `${hour % 12 || 12}:${String(minute % 60).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

const timeValue = (minute: number | undefined) =>
  minute === undefined ? "" : `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

export function minuteOf(value: string) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

export function entryText(entry: Entry) {
  const choice = choiceOf(entry);
  const { minute, reason, letterBrought } = entry.detail ?? {};
  return [
    choices.find(([value]) => value === choice)![1],
    minute === undefined ? "" : clockText(minute),
    reason ? absenceReasons.find(([value]) => value === reason)![1] : "",
    letterBrought ? "Letter" : "",
  ].filter(Boolean).join(" · ");
}

function timeField(label: string, hint: string, minute: number | undefined) {
  return `<label for="mark-time">${label}</label>
    <div class="time-field"><input id="mark-time" type="time" value="${timeValue(minute)}" aria-describedby="mark-hint">
    <button type="button" id="clear-time">Clear time</button></div>
    <p id="mark-hint" class="quiet">${hint}</p>`;
}

export function editorHtml(name: string, entry: Entry, canUndo: boolean, isToday: boolean) {
  const selected = choiceOf(entry);
  const { minute, reason, letterBrought } = entry.detail ?? {};
  const details = selected === "late"
    ? timeField("Arrival time", isToday ? "Starts at the phone’s current time. Edit it if needed." : "Add the arrival time if you know it. You can leave it blank.", minute)
    : selected === "left" ? timeField("Time left", "Use the time the learner left. You can edit it or leave it blank.", minute)
    : selected === "absent" ? `<label class="check-setting"><input type="checkbox" id="letter" ${letterBrought ? "checked" : ""}>Excuse letter brought</label>
      <p class="quiet" id="reason-label">Reason (optional)</p>
      <div class="chips" role="group" aria-labelledby="reason-label">${absenceReasons.map(([value, label]) =>
        `<button type="button" data-reason="${value}" aria-pressed="${reason === value}">${label}</button>`).join("")}</div>
      <p class="quiet">No private details needed. Your teacher decides if it is excused.</p>` : "";
  return `<div class="mark-editor" role="group" aria-label="Mark for ${escape(name)}">
    <div class="mark-choices">${choices.map(([value, label]) =>
      `<button type="button" data-choice="${value}" aria-pressed="${selected === value}">${label}</button>`).join("")}</div>
    ${details}
    <div class="actions"><button type="button" id="undo-mark" ${canUndo ? "" : "disabled"}>Undo mark</button>
    <button type="button" id="save-mark" class="primary">Save mark</button></div></div>`;
}
