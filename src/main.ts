import { showPhoneUpdateNote, watchForPhoneUpdate } from "./phoneUpdate";
import { openCodeScanner } from "./scanCode";
import { showPinRecovery } from "./pinRecovery";
import { createPhoneChecker } from "./phoneChecker";
import { createTabGuard } from "./tabGuard";
import notices from "../THIRD_PARTY_NOTICES?raw";
import { app, blockApp, click, discardScreen, errorSlot, escape, handleSubmit, message, pinField, promptPin, scanCodeButton, scanIllustration, show, statusBanner, stopCamera, unblockApp } from "./view";
import { addDays, dayName, monthName, nextMonth, today } from "./dates";
import {
  attendanceText, encryptFile, isClassDay, rosterOn, scoresText, type ScoresRequest, type Setup,
} from "./format";
import {
  acceptRequest, entryOf, hasUnsent, itemsOf, makeScoresFile, markSent, progress, removeTest, setItems, setScore,
  testRoster, wrongClass, type Change,
} from "./scores";
import {
  basicLosses, claimStorage, dbName, makeAttendanceFile, makePin, NewerData, openStorage, readClass, resetClassPin, refreshRoster, sameRosterContent, sentDays,
  StaleClass, writeClass,
  type BasicLosses, type Day, type PhoneClass,
} from "./storage";
import { choiceOf, choose, editorHtml, entryText, minuteOf, sameEntry, withDetail, type Choice, type Entry } from "./markEditor";
const dayLimit = 30;

let db: IDBDatabase;
let current: PhoneClass | undefined;
let month = "";
let note = "";
let checker: ReturnType<typeof createPhoneChecker>;
let offlineReady = false;
let applyWaitingPhoneUpdate: (() => void) | undefined;
let requestPhoneUpdate = () => {
  const result = app.querySelector("#phone-check-result");
  if (result) result.textContent = navigator.onLine ? "Couldn't check for updates." : "Couldn't check: offline";
};

async function save(next?: Omit<PhoneClass, "revision">) {
  const updated = next ? { ...next, revision: crypto.randomUUID() } : undefined;
  try {
    await writeClass(db, current, updated);
  } catch (error) {
    if (!(error instanceof StaleClass)) throw error;
    current = await readClass(db);
    note = "This change was not saved because the records changed in another tab. The latest records are loaded now. Open the day or test again and make the change here.";
    home();
    return false;
  }
  current = updated;
  return true;
}

function homeTile(id: string, icon: string, title: string, description: string, status = "") {
  return `<button type="button" class="home-tile" id="${id}" aria-labelledby="${id}-title"
    aria-describedby="${id}-description${status ? ` ${id}-status` : ""}">
    <span class="home-icon home-icon--${icon}" aria-hidden="true"><i></i></span>
    <span><strong id="${id}-title">${title}</strong><span id="${id}-description">${description}</span>
      ${status ? `<span class="home-unsent" id="${id}-status">${status}</span>` : ""}</span>
    <span class="tile-chevron" aria-hidden="true"></span>
  </button>`;
}

function home(): void {
  const status = offlineReady ? "Ready to use offline." : "Keep this page open until it’s ready to use offline.";
  const unsent = current ? Object.values(current.days).filter(day => day.sentAt === null).length : 0;
  show(`<section class="phone-home"><h1 class="visually-hidden">Home</h1>
    ${current ? `<p class="home-class">Class: <strong>${escape(current.setup.label)}</strong></p>` : ""}
    ${statusBanner(note)}
    <div class="home-tiles">
      ${homeTile("attendance", "calendar", "Attendance", "Mark who is absent, late or left class, then send to your teacher.",
        unsent ? `${unsent} ${unsent === 1 ? "day" : "days"} not sent` : "")}
      ${homeTile("tests", "scores", "Test scores", "Type each learner's score for a test.")}
      ${homeTile("answer-checker", "sheets", "Check answer sheets", "Photograph shaded answer sheets.")}
    </div>
    <div class="home-links">
      <a href="#how-it-works" id="help" class="small-link">How it works</a>
      ${current ? '<a href="#class-options" id="options" class="small-link">Class options</a>' : ""}
      <a href="#licences" id="licences" class="small-link">Licences</a>
    </div>
    <div class="phone-update-tools">
      <span class="phone-version">Ednovera Secretary ${import.meta.env.PHONE_VERSION}</span>
      <button type="button" id="phone-check-update">Check for update</button>
      <p id="phone-check-result" class="quiet" role="status"></p>
      <p class="quiet">See your app version and check for updates on Home.</p>
    </div>
    <p id="offline-status" class="quiet home-offline" role="status">${status}</p>
  </section>`, { updateSafe: true });
  note = "";
  click("attendance", showMonth);
  click("tests", showTests);
  click("answer-checker", () => void checker.open());
  click("phone-check-update", () => requestPhoneUpdate());
  click("help", event => { event.preventDefault(); showHelp(); });
  click("options", event => { event.preventDefault(); showOptions(); });
  click("licences", event => { event.preventDefault(); showLicences(); });
  applyWaitingPhoneUpdate?.();
}

type ScanPurpose = "attendance" | "scores" | "answers";
type ClassScan = { back: () => void; destination: () => void; notice: string };

function scan(purpose: ScanPurpose, back: () => void) {
  const classForScores = purpose === "scores" && !current;
  openCodeScanner({
    back, classLink: () => current?.setup.linkId,
    setup: setup => acceptSetup(setup, {
      back,
      destination: classForScores ? showTests : showMonth,
      notice: classForScores || purpose === "attendance" ? "" : "That was the class code — opened Attendance.",
    }),
    scores: request => acceptTest(request, purpose === "scores" ? "" : "That was the test-scores code — opened Test scores."),
    answers: session => checker.accept(session,
      purpose === "answers" ? "" : "That was the answer-sheet code — opened Check answer sheets.", back),
  });
}

function finishClassScan(flow: ClassScan, status: string) {
  note = [flow.notice, status].filter(Boolean).join(" ");
  flow.destination();
}

async function acceptSetup(setup: Setup, flow: ClassScan) {
  if (!current) return setPin(setup, flow);
  if (current.setup.linkId !== setup.linkId) {
    return askPin("Teacher PIN needed to change to a different class", flow.notice || "This protects the class already on this phone.",
      () => showReplacement(setup, flow), flow.back);
  }
  if (current.setup.key !== setup.key || setup.rosterVersion < current.setup.rosterVersion) {
    return finishClassScan(flow, "This class-list code is older than the list on your phone. Ask your teacher to open Secretary’s phone and show the latest code.");
  }
  // A code that only says the teacher's Ednovera now reads (or no longer reads) detailed files is saved too.
  if (setup.rosterVersion === current.setup.rosterVersion && sameRosterContent(current.setup, setup)
    && current.setup.attendanceFileMax === setup.attendanceFileMax) {
    return finishClassScan(flow, "This class list is already up to date.");
  }
  if (await save(refreshRoster(current, setup))) {
    finishClassScan(flow, "Class list updated. Your saved days are still here.");
  }
}

function setPin(setup: Setup, flow: ClassScan, cancel = flow.back) {
  show(`<h1>Teacher PIN (for your teacher only)</h1><p>${escape(setup.label)} · ${escape(setup.year)}</p>
    ${statusBanner(flow.notice)}
    <p>Your teacher chooses this PIN and keeps it secret. Don't share it with classmates.</p>
    <p>You don't need it to mark attendance, save days or send them to your teacher.</p>
    <p>It is needed only to: remove this class · change to a different class · change a day sent more than 30 days ago · remove a test.</p>
    <form class="stack">${pinField("4-digit PIN", "pin")}${pinField("Repeat PIN", "repeat")}
    ${errorSlot}<button class="primary" type="submit">Save class</button><button type="button" id="cancel">Cancel</button></form>`);
  click("cancel", cancel);
  handleSubmit(async values => {
    const pin = String(values.get("pin"));
    if (!/^\d{4}$/.test(pin) || pin !== values.get("repeat")) return message("The PIN must be four digits and match Repeat PIN. Enter the same four digits in both boxes.");
    if (await save({ setup, pin: await makePin(pin), days: {} })) {
      month = "";
      finishClassScan(flow, "Class saved on this phone.");
    }
  });
}

function askPin(title: string, description: string, verified: () => void, cancel = home) {
  if (!current) return home();
  promptPin(current.pin, title, description, verified, cancel, recoverPin);
}

function showReplacement(setup: Setup, flow: ClassScan) {
  const unsent = Object.values(current?.days ?? {}).some(day => day.sentAt === null);
  show(`<h1>Replace this class?</h1><p>${unsent ? "Replacing this class will erase its unsent days. Tap Send unsent days first to keep them."
    : "Replacing this class removes it from this phone. Tap Keep this class to cancel."}</p>
    ${statusBanner(flow.notice)}
    <p>New class: <strong>${escape(setup.label)}</strong></p>
    <div class="stack">${unsent ? '<button class="primary" id="send-first">Send unsent days first</button>' : ""}
    <button id="replace" class="danger">Replace class</button><button id="cancel">Keep this class</button></div>`);
  const back = () => showReplacement(setup, flow);
  click("send-first", () => showSend(back));
  click("replace", () => setPin(setup, flow, back));
  click("cancel", flow.back);
}

function showMonth(): void {
  if (!current) {
    show(`<button id="back">Back to home</button><h1>Attendance</h1>${statusBanner(note)}
      ${scanIllustration("Ask your teacher to open <strong>Attendance → Secretary’s phone</strong> in Ednovera and show the class code.")}
      ${scanCodeButton("class")}`, { updateSafe: true });
    note = "";
    click("back", home);
    click("scan-code", () => scan("attendance", showMonth));
    return;
  }
  const { setup, days } = current;
  const now = today();
  const months: string[] = [];
  for (let m = setup.calendar.start.slice(0, 7); m <= now.slice(0, 7); m = nextMonth(m)) months.push(m);
  if (!months.includes(month)) {
    const last = addDays(setup.calendar.start, setup.calendar.days - 1);
    month = (now < last ? now : last).slice(0, 7);
  }

  const unsent = Object.values(days).filter(day => day.sentAt === null).length;
  let rows = "";
  if (months.length > 0) {
    for (let date = month + "-01"; date.startsWith(month); date = addDays(date, 1)) {
      const future = date > now;
      const classDay = isClassDay(setup.calendar, date);
      const day = days[date];
      const status = !classDay ? "No class" : future ? "Future day"
        : !day ? "Not marked" : day.sentAt === null ? "Saved, not sent" : "Sent";
      const tone = !day ? "" : day.sentAt === null ? "unsent" : "sent";
      rows += `<li><button class="row" data-date="${date}" ${future || !classDay ? "disabled" : ""}>
        <span>${dayName(date)}</span><span class="status ${tone}">${status}</span></button></li>`;
    }
  }
  show(`<a href="#home" id="class-home" class="small-link">Home</a><h1>Attendance</h1><p class="quiet">${escape(setup.label)}</p>
    ${statusBanner(note)}
    ${scanCodeButton("class", false)}
    <p class="banner">${unsent} ${unsent === 1 ? "day" : "days"} not yet sent</p>
    <div class="actions"><button id="send" ${unsent ? "" : "disabled"}>Choose days to send</button></div>
    ${months.length ? `<label>Month<select id="month">${months.map(m =>
      `<option value="${m}" ${m === month ? "selected" : ""}>${monthName(m)}</option>`).join("")}</select></label>
    <ul class="rows" aria-label="Attendance days">${rows}</ul>` : "<p>The class calendar has not started yet.</p>"}`, { updateSafe: true });
  note = "";
  app.querySelector<HTMLSelectElement>("#month")?.addEventListener("change", event => {
    month = (event.currentTarget as HTMLSelectElement).value;
    showMonth();
    app.querySelector<HTMLSelectElement>("#month")?.focus();
  });
  for (const button of app.querySelectorAll<HTMLButtonElement>("button[data-date]:enabled")) {
    button.onclick = () => openDay(button.dataset.date!);
  }
  click("send", () => showSend());
  click("class-home", event => { event.preventDefault(); home(); });
  click("scan-code", () => scan("attendance", showMonth));
  applyWaitingPhoneUpdate?.();
}

function openDay(date: string) {
  if (!current || date > today() || !isClassDay(current.setup.calendar, date)) return home();
  const lastSent = current.days[date]?.lastSentAt;
  const cutoff = addDays(today(), -dayLimit);
  if (lastSent && lastSent < cutoff) {
    return askPin("Teacher PIN needed to change an old attendance day", "This day was sent more than 30 days ago.",
      () => showDay(date), showMonth);
  }
  showDay(date);
}

function showDay(date: string) {
  if (!current) return home();
  const day = current.days[date];
  const roster = rosterOn(current.setup.learners, date);
  const marks: Day["marks"] = { ...day?.marks };
  const details: NonNullable<Day["details"]> = { ...day?.details };
  let dirty = false;
  // The learner whose editor is open, the mark being edited there, and what each learner had before each change.
  let open: { code: string; entry: Entry } | undefined;
  const history = new Map<string, Entry[]>();

  show(`<button id="back">Back to month</button><h1>${dayName(date)}</h1>
    <p class="quiet">Tap a name to mark them. Everyone else is present.</p>
    <div class="totals" aria-label="Attendance totals">
    <span><strong id="present"></strong>Present</span><span><strong id="absent"></strong>Absent</span><span><strong id="late"></strong>Late</span><span><strong id="left"></strong>Left class</span></div>
    ${roster.length ? `<ul class="rows">${roster.map(({ c, n }) =>
      `<li><button type="button" class="row" data-code="${c}" aria-expanded="false"><span>${escape(n)}</span><span class="status"></span></button></li>`).join("")}</ul>`
      : "<p>No learners were in this class on this day.</p>"}
    <div class="sticky">${errorSlot}<button class="primary" id="save" ${roster.length ? "" : "disabled"}>Save day</button></div>`);

  const entryOf = (code: string): Entry => withDetail(marks[code], details[code] ?? {});
  const shown = (code: string) => (open?.code === code ? open.entry : entryOf(code));
  const rowButton = (code: string) => app.querySelector<HTMLButtonElement>(`[data-code="${code}"]`)!;

  function set(code: string, { mark, detail }: Entry) {
    if (mark) marks[code] = mark; else delete marks[code];
    if (detail) details[code] = detail; else delete details[code];
    dirty = true;
  }

  function commit() {
    if (!open) return;
    const { code, entry } = open;
    const before = entryOf(code);
    if (sameEntry(before, entry)) return;
    history.set(code, [...(history.get(code) ?? []), before]);
    set(code, entry);
  }

  function updateRow(code: string) {
    const button = rowButton(code);
    const entry = shown(code);
    const status = button.querySelector<HTMLElement>(".status")!;
    const choice = choiceOf(entry);
    status.textContent = entryText(entry);
    status.className = "status " + (choice === "left" ? "late" : choice);
    button.setAttribute("aria-expanded", String(open?.code === code));
  }

  function updateTotals() {
    const totals = { present: 0, absent: 0, late: 0, left: 0 };
    for (const { c } of roster) totals[choiceOf(shown(c))]++;
    for (const [mark, count] of Object.entries(totals)) app.querySelector("#" + mark)!.textContent = String(count);
  }

  const canUndo = () => Boolean(open && (!sameEntry(open.entry, entryOf(open.code)) || history.get(open.code)?.length));

  function close() {
    if (!open) return;
    const { code } = open;
    open = undefined;
    app.querySelector(".mark-editor")?.remove();
    updateRow(code);
    updateTotals();
  }

  // Redraws the open editor and puts the focus back on the control that was used.
  function render(focus?: string) {
    if (!open) return;
    const { code, entry } = open;
    app.querySelector(".mark-editor")?.remove();
    const button = rowButton(code);
    const name = roster.find(learner => learner.c === code)!.n;
    button.insertAdjacentHTML("afterend", editorHtml(name, entry, canUndo(), date === today()));
    const editor = button.parentElement!.querySelector<HTMLElement>(".mark-editor")!;
    const edit = (next: Entry, control?: string) => {
      open = { code, entry: next };
      updateRow(code);
      updateTotals();
      render(control);
    };
    for (const control of editor.querySelectorAll<HTMLButtonElement>("[data-choice]")) {
      control.onclick = () => {
        const now = new Date();
        const nowMinute = date === today() ? now.getHours() * 60 + now.getMinutes() : undefined;
        edit(choose(open!.entry, control.dataset.choice as Choice, nowMinute), `[data-choice="${control.dataset.choice}"]`);
      };
    }
    // The time box is not redrawn while it is being typed in.
    editor.querySelector<HTMLInputElement>("#mark-time")?.addEventListener("change", event => {
      const minute = minuteOf((event.currentTarget as HTMLInputElement).value);
      const kind = open!.entry.detail?.kind ?? (minute === undefined ? undefined : "LATE_ARRIVAL");
      open = { code, entry: withDetail("tardy", { ...open!.entry.detail, kind, minute }) };
      updateRow(code);
      editor.querySelector<HTMLButtonElement>("#undo-mark")!.disabled = !canUndo();
    });
    editor.querySelector<HTMLButtonElement>("#clear-time")?.addEventListener("click", () =>
      edit(withDetail("tardy", { ...open!.entry.detail, minute: undefined }), "#mark-time"));
    editor.querySelector<HTMLInputElement>("#letter")?.addEventListener("change", event =>
      edit(withDetail("absent", { ...open!.entry.detail, letterBrought: (event.currentTarget as HTMLInputElement).checked ? true : undefined }), "#letter"));
    for (const control of editor.querySelectorAll<HTMLButtonElement>("[data-reason]")) {
      const reason = control.dataset.reason as NonNullable<Entry["detail"]>["reason"];
      control.onclick = () => edit(withDetail("absent", { ...open!.entry.detail, reason: open!.entry.detail?.reason === reason ? undefined : reason }),
        `[data-reason="${reason}"]`);
    }
    editor.querySelector<HTMLButtonElement>("#undo-mark")!.onclick = () => {
      // First back to what was saved for this learner; once there, back one saved change.
      if (sameEntry(open!.entry, entryOf(code))) {
        const before = history.get(code)?.pop();
        if (!before) return;
        set(code, before);
      }
      edit(entryOf(code), "#undo-mark:enabled, [data-choice][aria-pressed=true]");
    };
    editor.querySelector<HTMLButtonElement>("#save-mark")!.onclick = () => {
      commit();
      close();
      rowButton(code).focus();
    };
    if (focus) editor.querySelector<HTMLElement>(focus)?.focus();
  }

  for (const button of app.querySelectorAll<HTMLButtonElement>("[data-code]")) {
    const code = button.dataset.code!;
    updateRow(code);
    button.onclick = () => {
      const closing = open?.code === code;
      commit();
      close();
      if (closing) return;
      open = { code, entry: entryOf(code) };
      updateRow(code);
      render();
    };
  }
  updateTotals();

  click("back", () => {
    const pending = dirty || Boolean(open && !sameEntry(open.entry, entryOf(open.code)));
    if (!pending || window.confirm("Leave without saving these changes?")) showMonth();
  });
  const saveButton = app.querySelector<HTMLButtonElement>("#save")!;
  saveButton.onclick = async () => {
    if (!current || saveButton.disabled) return;
    commit();
    close();
    saveButton.disabled = true;
    const controls = app.querySelectorAll<HTMLButtonElement>("#back, [data-code]");
    controls.forEach(control => { control.disabled = true; });
    try {
      const changed = !day || roster.some(({ c }) => !sameEntry(entryOf(c), withDetail(day.marks[c], day.details?.[c] ?? {})));
      if (changed && !(await save({
        ...current,
        days: { ...current.days, [date]: { marks, ...(Object.keys(details).length ? { details } : {}), sentAt: null, lastSentAt: day?.lastSentAt ?? null } },
      }))) return;
      note = "Day saved.";
      showMonth();
    } catch {
      message("The phone could not save this day. Tap Save day again.");
      saveButton.disabled = false;
      controls.forEach(control => { control.disabled = false; });
    }
  };
}

type Prepared = { month: string; date: string; attachment: File; days: string[] };
const cannotShare = "This browser can’t send files directly. Use Download file to save a copy you can send.";

function attendanceAttachment(snapshot: PhoneClass, month: string, date: string): Prepared {
  const label = snapshot.setup.label.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 65).replace(/-+$/, "").toLowerCase() || "class";
  const file = makeAttendanceFile(snapshot, month);
  const text = attendanceText(encryptFile(snapshot.setup, file));
  const attachment = new File([text], `attendance-${label}-${date}.txt`, { type: "text/plain" });
  return { month, date, attachment, days: file.days.map(day => day.date) };
}

// The share and download buttons of a screen that sends one attendance file.
function wireSend(snapshot: PhoneClass, prepare: () => Prepared | undefined, back: () => void) {
  const shareButton = app.querySelector<HTMLButtonElement>("#share")!;
  const downloadLink = app.querySelector<HTMLAnchorElement>("#download")!;
  if (!navigator.share || !navigator.canShare) message(cannotShare);

  async function send(useShare: boolean) {
    if (shareButton.disabled) return;
    shareButton.disabled = true;
    message("");
    try {
      const prepared = prepare();
      if (!prepared) return;
      const { attachment, days } = prepared;
      if (useShare) {
        const data = { files: [attachment] };
        if (!navigator.share || !navigator.canShare?.(data)) {
          message(cannotShare);
          return;
        }
        await navigator.share(data);
      } else {
        const url = URL.createObjectURL(attachment);
        const link = document.createElement("a");
        link.href = url;
        link.download = attachment.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
      }
      if (app.contains(downloadLink)) confirmReceipt(snapshot, days, back);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      message(error instanceof Error && error.message.startsWith("Too many") ? error.message
        : useShare ? "The phone could not share the file. Tap Download file and send it to the teacher." : "The phone could not download the file. Tap Download file again.");
    } finally {
      shareButton.disabled = false;
    }
  }
  click("share", () => void send(true));
  downloadLink.onclick = event => {
    event.preventDefault();
    void send(false);
  };
}

function showSend(back = showMonth, chosen = "") {
  const snapshot = current;
  if (!snapshot) return home();
  const sendable = Object.keys(snapshot.days).filter(date => snapshot.days[date].sentAt === null).sort();
  if (!sendable.length) return back();
  const months = [...new Set(sendable.map(date => date.slice(0, 7)))];
  show(`<h1>Send to teacher</h1><p>Choose which saved days to put in one attendance file.</p>
    <label>Days to send<select id="send-month"><option value="">All unsent days</option>
    ${months.map(m => `<option value="${m}" ${m === chosen ? "selected" : ""}>${monthName(m)}</option>`).join("")}</select></label>
    ${errorSlot}<div class="stack"><button class="primary" id="share">Send to teacher</button>
    <a class="download-link" href="#download" id="download">Download file</a>
    <button id="cancel">Cancel</button></div>`);
  const monthSelect = app.querySelector<HTMLSelectElement>("#send-month")!;

  let prepared: Prepared | undefined;
  wireSend(snapshot, () => {
    const month = monthSelect.value;
    // When details would be left behind, the secretary is told exactly which before anything is sent.
    const losses = basicLosses(snapshot, month);
    if (losses.late.length || losses.left.length || losses.absent.length) {
      showBasicWarning(snapshot, month, losses, back);
      return undefined;
    }
    const date = today();
    if (prepared?.month !== month || prepared.date !== date) prepared = attendanceAttachment(snapshot, month, date);
    return prepared;
  }, back);
  click("cancel", back);
}

function showBasicWarning(snapshot: PhoneClass, month: string, losses: BasicLosses, back: () => void) {
  const names = new Map(snapshot.setup.learners.map(learner => [learner.c, learner.n]));
  const section = (title: string, text: string, lost: BasicLosses["late"]) => lost.length ? `<li><strong>${title}</strong><br>
    <span class="quiet">${text}</span>
    <details><summary>${lost.length} ${lost.length === 1 ? "mark" : "marks"}</summary><ul>${lost.map(({ code, date }) =>
      `<li>${escape(names.get(code) ?? "")} · ${escape(dayName(date))}</li>`).join("")}</ul></details></li>` : "";
  show(`<h1>Your teacher’s Ednovera uses the older file.</h1>
    <p>The attendance marks can still be sent, but some details won’t go with them.</p>
    <h2>What will be sent</h2><ul class="panel lost-details">
    ${section("Late arrival → Late", "Arrival time won’t be sent.", losses.late)}
    ${section("Left class → Tardy (shows as late)", "The time and the difference between arriving late and leaving early won’t be sent.", losses.left)}
    ${section("Absent → Absent", "Reason and letter checkbox won’t be sent.", losses.absent)}
    </ul>
    <p>You can go back and ask your teacher for a new class QR instead. Your marks stay on this phone until you finish sending.</p>
    ${errorSlot}<div class="stack"><button class="primary" id="share">Send basic attendance</button>
    <a class="download-link" href="#download" id="download">Download basic file</a>
    <button id="cancel">Go back</button></div>`);
  let prepared: Prepared | undefined;
  wireSend(snapshot, () => {
    const date = today();
    if (prepared?.date !== date) prepared = attendanceAttachment(snapshot, month, date);
    return prepared;
  }, back);
  click("cancel", () => showSend(back, month));
}

function confirmReceipt(snapshot: PhoneClass, dates: string[], back: () => void) {
  show(`<h1>Did the teacher receive it?</h1><p>Check with your teacher before marking ${dates.length === 1 ? "this day" : "these days"} as sent.</p>
    <p class="quiet">Once you tap Yes, times, reasons and letter ticks for ${dates.length === 1 ? "this day" : "these days"} are removed from this phone.</p>
    ${errorSlot}<div class="stack"><button class="primary" id="yes">Yes</button>
    <button id="no">Not yet</button></div>`);
  click("no", back);
  const yes = app.querySelector<HTMLButtonElement>("#yes")!;
  yes.onclick = async () => {
    if (yes.disabled || current !== snapshot) return;
    yes.disabled = true;
    try {
      const days = sentDays(snapshot.days, dates, new Date().toISOString(), today());
      if (await save({ ...snapshot, days })) {
        note = `${dates.length} ${dates.length === 1 ? "day" : "days"} marked as sent.`;
        back();
      }
    } catch {
      message("The phone could not mark the days as sent. Confirm receipt again after checking with the teacher.");
      yes.disabled = false;
    }
  };
}

function showOptions() {
  show(`<h1>Class options</h1><div class="stack">${scanCodeButton("class")}
    <button id="help">How it works</button><button id="remove" class="danger">Remove this class from the phone</button>
    <button id="back">Back to home</button></div>`);
  click("back", home);
  click("scan-code", () => scan("attendance", showOptions));
  click("help", () => showHelp(showOptions));
  click("remove", () => askPin("Teacher PIN needed to remove this class", "This protects the class and its saved days on this phone.", showRemoval, showOptions));
}

function showRemoval() {
  show(`<h1>Remove this class?</h1><p>This removes the class and all its saved days from this phone.</p>
    ${errorSlot}<div class="stack"><button id="remove" class="danger">Remove class</button>
    <button id="cancel">Keep this class</button></div>`);
  click("cancel", showOptions);
  const remove = app.querySelector<HTMLButtonElement>("#remove")!;
  remove.onclick = async () => {
    remove.disabled = true;
    try {
      if (await save()) { month = ""; home(); }
    } catch {
      message("The phone could not remove the class. Tap Remove class again.");
      remove.disabled = false;
    }
  };
}

// ---------------------------------------------------------------------------
// Form 14 test scores (FORMAT.md section 9)
// ---------------------------------------------------------------------------

let changes: Promise<unknown> = Promise.resolve();

// One change at a time, each applied to the phone's latest class, so quick typing can never overwrite itself.
function change(make: (phone: PhoneClass) => Change): Promise<Change> {
  const run = async (): Promise<Change> => {
    if (!current) return { ok: false, message: "No class list is saved on this phone. Open Test scores and tap Scan class code." };
    const result = make(current);
    if (!result.ok || result.next === current) return result;
    return (await save(result.next)) ? result : { ok: false, message: "The phone could not save the change. Review the latest scores and enter the value again." };
  };
  const next = changes.then(run, run);
  changes = next.catch(() => undefined);
  return next;
}

const testOf = (eventId: number) => current?.tests?.[String(eventId)];

async function acceptTest(request: ScoresRequest, routed = "") {
  if (!current) {
    note = routed;
    return showTests();
  }
  let outcome: ReturnType<typeof acceptRequest>;
  try {
    outcome = acceptRequest(current, request);
  } catch (error) {
    note = error instanceof Error ? error.message : wrongClass;
    return showTests();
  }
  if (!(await save(outcome.next))) return;
  note = outcome.olderList ? "The phone’s class list is older than this test code. Scan the latest class-list code."
    : outcome.added ? `Test saved: ${request.title}.` : "Test updated. The scores you entered are kept.";
  note = [routed, note].filter(Boolean).join(" ");
  showTest(request.eventId);
}

function showTests() {
  const tests = Object.values(current?.tests ?? {}).sort((a, b) => b.date.localeCompare(a.date) || b.eventId - a.eventId);
  show(`<button id="back">Back to home</button><h1>Test scores</h1>
    ${note ? `<p role="status" class="banner">${escape(note)}</p>` : ""}
    ${tests.length ? `<ul class="rows" aria-label="Tests">${tests.map(test => {
      const unsent = test.subjects.length > 0 && hasUnsent(test);
      return `<li><button class="row" data-event="${test.eventId}"><span><strong>${escape(test.title)}</strong><br>
        <small>${escape(dayName(test.date))} · ${test.subjects.length} ${test.subjects.length === 1 ? "subject" : "subjects"}</small></span>
        <span class="status ${unsent ? "unsent" : ""}">${unsent ? "Not sent" : ""}</span></button></li>`;
    }).join("")}</ul>` : scanIllustration(current
      ? "Ask your teacher to open the test in <strong>Form 14 → My secretary, on a phone → Show the test QR</strong> in Ednovera."
      : "Test scores need the class list first. Scan the class code from your teacher’s <strong>Attendance → Secretary’s phone</strong> screen.")}
    <div class="stack">${scanCodeButton(current ? "test" : "class")}</div>`, { updateSafe: true });
  note = "";
  click("back", home);
  click("scan-code", () => scan("scores", showTests));
  for (const button of app.querySelectorAll<HTMLButtonElement>("[data-event]")) {
    button.onclick = () => showTest(Number(button.dataset.event));
  }
}

function showTest(eventId: number) {
  const test = testOf(eventId);
  if (!current || !test) return showTests();
  const { setup } = current;
  const unsent = hasUnsent(test);
  show(`<button id="back">Back to tests</button><h1>${escape(test.title)}</h1>
    <p class="quiet">${escape(dayName(test.date))}</p>
    ${note ? `<p role="status" class="banner">${escape(note)}</p>` : ""}
    <ul class="rows" aria-label="Subjects">${test.subjects.map(subject => {
      const items = itemsOf(test, subject);
      const { entered, total } = progress(setup, test, subject.i);
      const entry = entryOf(test, subject.i);
      const state = entry.dirty ? "Not sent" : entered || entry.items ? "Sent" : "";
      return `<li><button class="row" data-subject="${subject.i}"><span><strong>${escape(subject.c)}</strong> ${escape(subject.n)}<br>
        <small>items: ${items === null ? "not set" : escape(items)} · ${entered} of ${total} entered</small></span>
        <span class="status ${entry.dirty ? "unsent" : "sent"}">${state}</span></button></li>`;
    }).join("")}</ul>
    <div class="stack"><button class="primary" id="send-scores" ${unsent ? "" : "disabled"}>Send scores to teacher</button>
    ${scanCodeButton("test", false)}
    <button id="remove-test" class="danger">Remove this test from the phone</button></div>`, { updateSafe: true });
  note = "";
  click("back", showTests);
  click("scan-code", () => scan("scores", () => showTest(eventId)));
  click("send-scores", () => showSendScores(eventId));
  click("remove-test", () => askPin("Teacher PIN needed to remove this test", "This removes the test and the scores entered for it from this phone.",
    () => showRemoveTest(eventId), () => showTest(eventId)));
  for (const button of app.querySelectorAll<HTMLButtonElement>("[data-subject]")) {
    button.onclick = () => showSubject(eventId, Number(button.dataset.subject));
  }
}

function showRemoveTest(eventId: number) {
  const test = testOf(eventId);
  if (!test) return showTests();
  const unsent = hasUnsent(test);
  show(`<h1>Remove this test?</h1><p><strong>${escape(test.title)}</strong></p>
    <p>${unsent ? "Removing this test will erase its unsent scores. Tap Send scores first to keep them." : "The scores you entered for it will be removed from this phone."}</p>
    ${errorSlot}<div class="stack">${unsent ? '<button class="primary" id="send-first">Send scores first</button>' : ""}
    <button id="remove" class="danger">Remove test</button><button id="cancel">Keep this test</button></div>`);
  click("cancel", () => showTest(eventId));
  click("send-first", () => showSendScores(eventId, () => showRemoveTest(eventId)));
  const remove = app.querySelector<HTMLButtonElement>("#remove")!;
  remove.onclick = async () => {
    remove.disabled = true;
    const result = await change(phone => ({ ok: true, next: removeTest(phone, eventId) }));
    if (result.ok) {
      note = "Test removed from this phone.";
      showTests();
    } else {
      message(result.message);
      remove.disabled = false;
    }
  };
}

function showSubject(eventId: number, subjectId: number) {
  const test = testOf(eventId);
  const subject = test?.subjects.find(item => item.i === subjectId);
  if (!current || !test || !subject) return showTests();
  const roster = testRoster(current.setup, test);
  const entry = entryOf(test, subjectId);
  const items = itemsOf(test, subject);
  const itemsBlock = subject.locked
    ? `<p class="panel">Total items: <strong>${escape(subject.items ?? "")}</strong><br><small class="quiet">Set by your teacher.</small></p>`
    : `<label>Total items<input id="items" inputmode="decimal" enterkeyhint="next" autocomplete="off" value="${escape(items ?? "")}" placeholder="not set" aria-describedby="items-error"></label>
       <p id="items-error" class="notice" role="alert" hidden></p>`;
  show(`<button id="back">Back to subjects</button><h1>${escape(subject.n)}</h1>
    <p class="quiet">${escape(test.title)} · ${escape(dayName(test.date))}</p>
    ${itemsBlock}
    <p id="items-hint" class="quiet" ${items === null ? "" : "hidden"}>Enter the total number of items first. Then type each learner’s score.</p>
    <p id="progress" class="banner" role="status" aria-live="polite"></p>
    ${roster.length ? `<ul class="rows score-list" aria-label="Scores">${roster.map(({ c, n }) => `<li class="score-row" data-code="${c}">
      <label for="score-${c}">${escape(n)}</label>
      <div class="field"><input id="score-${c}" class="score" inputmode="decimal" enterkeyhint="next" autocomplete="off" value="${escape(entry.scores[c] ?? "")}"
        ${items === null ? "disabled" : ""} aria-describedby="error-${c}">
      <button type="button" class="clear" data-clear="${c}" aria-label="Clear the score of ${escape(n)}">Clear</button></div>
      <p id="error-${c}" class="notice" role="alert" hidden></p></li>`).join("")}</ul>`
      : "<p>No learners were in this class on the day of the test.</p>"}
    <div class="sticky actions"><button id="next" ${roster.length ? "" : "disabled"}>Next</button><button class="primary" id="done">Done</button></div>`);

  const inputs = [...app.querySelectorAll<HTMLInputElement>("input.score")];
  const refresh = () => {
    const latest = testOf(eventId);
    if (!current || !latest) return;
    const { entered, total } = progress(current.setup, latest, subjectId);
    app.querySelector("#progress")!.textContent = `${entered} of ${total} entered`;
    const now = itemsOf(latest, subject);
    app.querySelector<HTMLElement>("#items-hint")!.hidden = now !== null;
    for (const input of inputs) input.disabled = now === null;
  };
  refresh();
  const problem = (id: string, text: string) => {
    const node = app.querySelector<HTMLElement>("#" + id)!;
    node.textContent = text;
    node.hidden = !text;
  };
  const codeOf = (input: HTMLInputElement) => input.closest<HTMLElement>("[data-code]")!.dataset.code!;

  app.querySelector<HTMLInputElement>("#items")?.addEventListener("input", async event => {
    const field = event.currentTarget as HTMLInputElement;
    const text = field.value.trim();
    // Empty, or "17." still being typed: nothing to save and nothing to complain about yet.
    if (text === "" || /^\d{1,6}[.,]$/.test(text)) return problem("items-error", "");
    const result = await change(phone => setItems(phone, testOf(eventId)!, subjectId, text));
    field.setAttribute("aria-invalid", String(!result.ok));
    problem("items-error", result.ok ? "" : result.message);
    refresh();
  });

  async function apply(input: HTMLInputElement, text: string) {
    const code = codeOf(input);
    const result = await change(phone => setScore(phone, testOf(eventId)!, subjectId, code, text));
    input.setAttribute("aria-invalid", String(!result.ok));
    problem("error-" + code, result.ok ? "" : result.message);
    refresh();
  }
  for (const input of inputs) {
    input.addEventListener("input", () => {
      const text = input.value.trim();
      if (/^\d{1,6}[.,]$/.test(text)) return problem("error-" + codeOf(input), "");
      void apply(input, text);
    });
    input.addEventListener("blur", () => {
      if (/^\d{1,6}[.,]$/.test(input.value.trim())) {
        input.value = input.value.trim().slice(0, -1);
        void apply(input, input.value);
      }
    });
    input.addEventListener("keydown", event => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      inputs[inputs.indexOf(input) + 1]?.focus();
    });
  }
  for (const button of app.querySelectorAll<HTMLButtonElement>("[data-clear]")) {
    button.onclick = () => {
      const input = app.querySelector<HTMLInputElement>("#score-" + button.dataset.clear)!;
      input.value = "";
      void apply(input, "");
      input.focus();
    };
  }
  // Tapping Next must not take the focus (and close the keypad) away from the learner being typed.
  let lastFocused = -1;
  for (const input of inputs) input.addEventListener("focus", () => { lastFocused = inputs.indexOf(input); });
  app.querySelector<HTMLButtonElement>("#next")?.addEventListener("pointerdown", event => event.preventDefault());
  click("next", () => {
    (inputs[lastFocused + 1] ?? inputs.find(input => input.value === "" && !input.disabled) ?? inputs[0])?.focus();
  });
  click("back", () => showTest(eventId));
  click("done", () => showTest(eventId));
}

const slug = (text: string) => text.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "").slice(0, 65).replace(/-+$/, "").toLowerCase() || "test";

function showSendScores(eventId: number, back: () => void = () => showTest(eventId)) {
  const snapshot = current;
  const test = testOf(eventId);
  if (!snapshot || !test) return showTests();
  if (!hasUnsent(test)) return back();
  show(`<h1>Send scores to teacher</h1><p><strong>${escape(test.title)}</strong></p>
    <p>One file with every subject you entered or changed since the last send.</p>
    ${errorSlot}<div class="stack"><button class="primary" id="share">Send to teacher</button>
    <a class="download-link" href="#download" id="download">Download file</a>
    <button id="cancel">Cancel</button></div>`);
  const shareButton = app.querySelector<HTMLButtonElement>("#share")!;
  const downloadLink = app.querySelector<HTMLAnchorElement>("#download")!;
  const cannotShare = "This browser can’t send files directly. Use Download file to save a copy you can send.";
  if (!navigator.share || !navigator.canShare) message(cannotShare);

  let prepared: { date: string; attachment: File; subjects: number[] } | undefined;
  async function send(useShare: boolean) {
    if (shareButton.disabled) return;
    shareButton.disabled = true;
    message("");
    try {
      const date = today();
      if (prepared?.date !== date) {
        const file = makeScoresFile(snapshot!.setup, testOf(eventId)!);
        const text = scoresText(encryptFile(snapshot!.setup, file));
        prepared = {
          date, subjects: file.subjects.map(item => item.i),
          attachment: new File([text], `scores-${slug(test!.title)}-${date}.txt`, { type: "text/plain" }),
        };
      }
      const { attachment, subjects } = prepared;
      if (useShare) {
        const data = { files: [attachment] };
        if (!navigator.share || !navigator.canShare?.(data)) {
          message(cannotShare);
          return;
        }
        await navigator.share(data);
      } else {
        const url = URL.createObjectURL(attachment);
        const link = document.createElement("a");
        link.href = url;
        link.download = attachment.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
      }
      if (app.contains(downloadLink)) confirmScoresReceipt(eventId, subjects, back);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      message(useShare ? "The phone could not share the file. Tap Download file and send it to the teacher." : "The phone could not download the file. Tap Download file again.");
    } finally {
      shareButton.disabled = false;
    }
  }
  click("share", () => void send(true));
  downloadLink.onclick = event => {
    event.preventDefault();
    void send(false);
  };
  click("cancel", back);
}

function confirmScoresReceipt(eventId: number, subjects: number[], back: () => void) {
  show(`<h1>Did the teacher receive it?</h1><p>Check with your teacher before marking these scores as sent.</p>
    ${errorSlot}<div class="stack"><button class="primary" id="yes">Yes</button><button id="no">Not yet</button></div>`);
  click("no", back);
  const yes = app.querySelector<HTMLButtonElement>("#yes")!;
  yes.onclick = async () => {
    if (yes.disabled) return;
    yes.disabled = true;
    const result = await change(phone => ({ ok: true, next: markSent(phone, eventId, subjects) }));
    if (result.ok) {
      note = "Scores marked as sent.";
      showTest(eventId);
    } else {
      message(result.message);
      yes.disabled = false;
    }
  };
}

function showHelp(back = home) {
  show(`<button id="back">Back</button><h1>How it works</h1>
    <h2>Attendance</h2><ol>
    <li>Tap <strong>Attendance → Scan class code</strong> and scan the teacher’s class code.</li>
    <li>Open a day, tap a name to mark them absent, late or left class, then tap <strong>Save day</strong>.</li>
    <li>Tap <strong>Choose days to send</strong> and send them to your teacher.</li>
    </ol><h2>Test scores</h2><ol>
    <li>Tap <strong>Test scores</strong>. Scan the class code first if asked, then tap <strong>Scan test code</strong>.</li>
    <li>Choose a subject and type the scores. Leave the score blank for an absent learner.</li>
    <li>Tap <strong>Send scores to teacher</strong>.</li>
    </ol><h2>Check answer sheets</h2><ol>
    <li>Tap <strong>Check answer sheets → Scan test code</strong>.</li>
    <li>Tap <strong>Scan answer sheets</strong> and photograph each shaded sheet.</li>
    <li>Tap <strong>Send to the laptop</strong>.</li>
    </ol>`);
  click("back", back);
}

function showLicences() {
  show(`<button id="back">Back to home</button><h1>Licences</h1>
    <pre class="licences">${escape(notices)}</pre>`, { updateSafe: true });
  click("back", home);
}

let outdated = false;
let takenOver = 0;
const tab = createTabGuard(dbName, showOtherTab);

function showOtherTab() {
  takenOver++;
  if (!outdated) blockApp("Ednovera is open in another tab", "Ednovera is already open in another tab. Close this tab, or tap Use this tab.", "Use this tab", useThisTab);
}

function showUpdated() {
  outdated = true;
  blockApp("Ednovera was updated", "Ednovera was updated. Tap Reload to continue.", "Reload", reloadUpdated);
}

async function reloadUpdated() {
  try {
    const registration = await navigator.serviceWorker?.getRegistration(import.meta.env.BASE_URL);
    await registration?.update().catch(() => undefined);
    if (registration?.waiting) {
      const changed = new Promise(resolve => {
        navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
        setTimeout(resolve, 3_000);
      });
      registration.waiting.postMessage({ type: "SKIP_WAITING" });
      await changed;
    }
  } finally { window.location.reload(); }
}

async function useThisTab() {
  await tab.take();
  await openApp();
}

// Reads the latest records. Screens and saved copies from before another tab had the app are dropped.
function recoverPin(back: () => void) {
  if (!current) return back();
  const expected = current;
  showPinRecovery(expected.setup, back, async (pin, active) => {
    current = await resetClassPin(db, expected, pin, active);
    // Never carry a PIN-gated destructive action across a reset.
    note = "The Teacher PIN was changed. Your saved records are still on this phone.";
    if (active()) home();
  });
}

async function openApp() {
  const before = takenOver;
  try {
    db ??= await openStorage({
      updated: showUpdated,
      replaced: showOtherTab,
      blocked: () => blockApp("Close the other Ednovera tab",
        "An older Ednovera tab is still open. Close the other Ednovera tabs. This page then continues by itself."),
    });
    await claimStorage(db);
    current = await readClass(db);
    // Another tab may have taken over while this one was opening.
    if (takenOver !== before) return;
    checker = createPhoneChecker(db, () => current?.pin, home, back => scan("answers", back), recoverPin);
    unblockApp();
    home();
  } catch (error) {
    if (error instanceof NewerData) return showUpdated();
    unblockApp();
    show("<h1>Could not open Ednovera</h1><p>The browser did not open Ednovera’s saved data. Allow this site to store data in your browser and reload the page.</p>", { updateSafe: true });
  }
}

async function start() {
  if (await tab.tryHold()) await openApp();
  else showOtherTab();

  showPhoneUpdateNote();
  void navigator.storage?.persist?.().catch(() => false);
  if (import.meta.env.PROD && "serviceWorker" in navigator) {
    try {
      const openingScreen = app.firstElementChild;
      const registration = await navigator.serviceWorker.register(import.meta.env.BASE_URL + "sw.js");
      const updates = watchForPhoneUpdate(registration);
      applyWaitingPhoneUpdate = updates.applyAutomatically;
      requestPhoneUpdate = updates.checkManually;
      await navigator.serviceWorker.ready;
      offlineReady = true;
      const status = app.querySelector("#offline-status");
      if (status) status.textContent = "Ready to use offline.";
      if (app.firstElementChild === openingScreen) applyWaitingPhoneUpdate();
    } catch {
      const status = app.querySelector("#offline-status");
      if (status) status.textContent = "The app could not get ready for offline use. Connect to the internet and reload this page.";
    }
  }
}

// Discard recovery on real page departure, not on app switching/visibility changes.
let resetLeftOnPageHide = false;
window.addEventListener("pagehide", () => {
  stopCamera();
  resetLeftOnPageHide = discardScreen() || resetLeftOnPageHide;
});
window.addEventListener("pageshow", event => {
  if (event.persisted && resetLeftOnPageHide && !app.hidden) home();
  resetLeftOnPageHide = false;
});
void start();
