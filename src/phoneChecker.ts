import { isFourUpSession } from "./fourUpAdapter";
import {
  alreadyScanned, differentTestMessage, identityKey, learnerIdentity, matchLearner, paperMismatchMessage,
  prepareReview, resolveItem, reviewedAnswers, sheetMismatchMessage,
} from "./answerReview";
import { startCameraFrames } from "./camera";
import { today } from "./dates";
import {
  answerSheetLimit, answersText, encryptAnswers, type AnswerLearner, type AnswerSession, type AnswerSheet, type SheetIdentity,
} from "./format";
import { changedSheetSignature, createAutoCapture, steadyTimeMs } from "./omr/autoCapture";
import { agreeOnReading, createSheetWatch } from "./omr/agreement";
import { LETTERS, sheetGeometry, type SheetConfig } from "./omr/layout";
import { readSheet, type Answer, type ReadResult } from "./omr/reader";
import { rowCrop } from "./omr/rowCrop";
import { openSheetPreviewWorker } from "./omr/sheetPreviewWorker";
import { readPhotoRaster, type SheetRaster } from "./photo";
import { removeCaptures } from "./scanBatch";
import {
  makePin, readAnswers, samePin, saveProblem, StaleClass, writeAnswers, type AnswerDraft, type AnswerTest, type PhoneAnswers, type Pin,
} from "./storage";
import { app, click, errorSlot, escape, handleSubmit, message, pinField, promptPin, scanCodeButton, scanIllustration, setCamera, show, statusBanner } from "./view";

function summary(session: AnswerSession) {
  const sections = session.sections.length;
  return `${escape(session.title)} · ${session.items} items · ${sections} ${sections === 1 ? "section" : "sections"}`;
}

function scannedIdentities({ sheets, pending }: AnswerTest) {
  return new Set([...sheets.map(identityKey), ...(pending ?? []).flatMap(draft => draft.identity ? [identityKey(draft.identity)] : [])]);
}

function progress(test: AnswerTest) {
  const { session } = test;
  const scanned = scannedIdentities(test);
  const count = session.learners.filter(learner => scanned.has(identityKey(learnerIdentity(session, learner)))).length;
  return `${count} of ${session.learners.length} scanned${test.pending?.length ? ` · ${test.pending.length} to check` : ""}`;
}

function notScanned(test: AnswerTest) {
  const { session } = test;
  const scanned = scannedIdentities(test);
  return `<details class="panel"><summary>Not scanned yet</summary>${session.sections.map(section => {
    const missing = session.learners.filter(learner =>
      learner.s === section.i && !scanned.has(identityKey(learnerIdentity(session, learner))));
    return `<h3>${escape(section.l)}</h3>${missing.length
      ? `<ul>${missing.map(({ n, k }) => `<li>${k} · ${escape(n)}</li>`).join("")}</ul>`
      : "<p>None</p>"}`;
  }).join("")}</details>`;
}

const scanCount = (count: number) => `${count} ${count === 1 ? "scan" : "scans"}`;
const reviewCount = (count: number) => count === 1
  ? "1 scan still needs review. Review it first, or send without it."
  : `${count} scans still need review. Review them first, or send without them.`;
const fourUpEnabled = import.meta.env.VITE_FOUR_UP_60 === "true";
const masterHelp = "Personal sheets know the learner and test. Master sheets rely on the class number, so check the name after each scan.";
const classNumber = (number: number) => String(number).padStart(3, "0");
const sectionLabel = (session: AnswerSession, section?: string) => session.sections.find(({ i }) => i === section)?.l;
const captureKey = (capture: AnswerTest["sheets"][number] | AnswerDraft) => {
  const identity = "items" in capture ? capture.identity : capture;
  return identity && identityKey(identity);
};

/** Master sheets carry no test or section, so the screen keeps saying which ones are being scanned. */
function sessionBanner(session: AnswerSession, section?: string) {
  const label = sectionLabel(session, section);
  return session.sheet === "MASTER" && label ? `<p class="session-banner">${escape(session.title)} · ${escape(label)}</p>` : "";
}

function learnerFor(session: AnswerSession, identity: SheetIdentity) {
  return session.learners.find(learner => identityKey(learnerIdentity(session, learner)) === identityKey(identity));
}

/** The learner a master sheet was matched to, large enough to notice a wrong name. */
function masterName(session: AnswerSession, identity?: SheetIdentity) {
  const name = identity ? learnerFor(session, identity)?.n ?? "Not on this section’s list" : "Choose the learner";
  const number = identity && "k" in identity ? `Class number ${classNumber(identity.k)}` : "No class number chosen";
  return `<strong class="master-name">${escape(name)}</strong><span class="master-number">${number}</span>`;
}
const checkCount = (count: number) => `${count} ${count === 1 ? "sheet needs" : "sheets need"} a quick check`;

type SendContinuation = { back: () => void; received: () => void };
type RecentScan = { previous: AnswerTest; identity?: SheetIdentity; status: string; clean: boolean; expires: number };
type SecondReading = { result: ReadResult; width: number; height: number };
const undoWindow = 7000;
type DuplicateChoices = Record<"keep" | "replace" | "skip", () => void | Promise<void>>;

export function createPhoneChecker(db: IDBDatabase, classPin: () => Pin | undefined, home: () => void, scanCode: (back: () => void) => void, recoverPin: (back: () => void) => void) {
  let saved: PhoneAnswers | undefined;
  function answerPinPrompt(expected: Pin, title: string, description: string, verify: () => void | Promise<void>, back: () => void) {
    const shared = samePin(expected, classPin());
    promptPin(expected, title, description, verify, back, shared ? recoverPin : undefined, !shared);
  }
  let audio: AudioContext | undefined;
  const cameraAppCrops = new Map<string, AnswerDraft["crops"]>();

  function pruneCameraAppCrops() {
    if (!cameraAppCrops.size) return;
    const pending = new Set(Object.values(saved?.tests ?? {}).flatMap(test => test.pending?.map(draft => draft.id) ?? []));
    for (const id of cameraAppCrops.keys()) if (!pending.has(id)) cameraAppCrops.delete(id);
  }

  function enableFeedback() {
    if (typeof navigator.vibrate === "function" || typeof AudioContext !== "function") return;
    try {
      audio ??= new AudioContext();
      void audio.resume().catch(() => undefined);
    } catch { /* The visual confirmation still works without audio. */ }
  }

  function confirmScan() {
    if (navigator.vibrate?.(70) || audio?.state !== "running") return;
    const note = audio.createOscillator();
    const volume = audio.createGain();
    const time = audio.currentTime;
    note.frequency.value = 720;
    volume.gain.setValueAtTime(0.11, time);
    volume.gain.exponentialRampToValueAtTime(0.001, time + 0.1);
    note.connect(volume).connect(audio.destination);
    note.start(time);
    note.stop(time + 0.1);
  }

  async function open(note = "") {
    show('<h1>Check answer sheets</h1><p role="status">Opening tests…</p>');
    try {
      saved = await readAnswers(db);
      pruneCameraAppCrops();
    } catch {
      show('<h1>Check answer sheets</h1><p role="alert">The phone could not open its saved tests. Tap Back, then Check answer sheets to try again.</p><button id="back">Back</button>');
      click("back", home);
      return;
    }
    const tests = Object.values(saved?.tests ?? {});
    show(`<button id="back">Back</button><h1>Check answer sheets</h1>
      ${note ? `<p class="banner" role="status">${escape(note)}</p>` : ""}
      ${tests.length ? `<ul class="rows" aria-label="Saved tests">${tests.map(test => `<li>
        <button class="row" data-set="${test.session.set}"><span><strong>${summary(test.session)}</strong><br>
        <small>${progress(test)}</small></span></button></li>`).join("")}</ul>`
        : scanIllustration("Ask your teacher to open the test’s <strong>Answer sheets → Scan with your phone</strong> in Ednovera.")}
      <div class="stack">${scanCodeButton("test")}</div>`, { updateSafe: true });
    click("back", home);
    click("scan-code", () => scanCode(() => void open()));
    for (const button of app.querySelectorAll<HTMLButtonElement>("[data-set]")) {
      button.onclick = () => overview(saved!.tests[Number(button.dataset.set)]);
    }
  }

  async function save(next?: Omit<PhoneAnswers, "revision">) {
    const updated = next ? { ...next, revision: crypto.randomUUID() } : undefined;
    try {
      await writeAnswers(db, saved, updated);
    } catch (error) {
      if (!(error instanceof StaleClass)) throw error;
      await open("The tests changed in another tab. Open the test again or scan the latest session code.");
      return false;
    }
    saved = updated;
    pruneCameraAppCrops();
    return true;
  }

  async function accept(session: AnswerSession, routed: string, back: () => void) {
    // A scan from either of the other tiles may arrive without opening the saved tests first.
    saved = await readAnswers(db);
    pruneCameraAppCrops();
    const existing = saved?.tests[session.set];
    const before = existing?.session;
    const changes = before ? [
      before.items !== session.items && { field: "items", old: before.items, next: session.items },
      before.choices !== session.choices && { field: "choices", old: before.choices, next: session.choices },
      before.sheet !== session.sheet && { field: "sheet kind", old: before.sheet === "MASTER" ? "master" : "personalized",
        next: session.sheet === "MASTER" ? "master" : "personalized" },
    ].filter(change => change !== false) : [];
    const keyChanged = before !== undefined && before.key !== session.key;
    const changed = keyChanged || changes.length > 0;
    const details = changes.map(({ field, old, next }) => field === "sheet kind" ? `${old} → ${next} sheets` : `${old} → ${next} ${field}`);
    const updateNote = changes.length === 1 && changes[0].field === "items"
      ? `Test updated: now ${session.items} items (was ${before?.items}).`
      : `Test updated: ${[...details, ...(keyChanged ? ["new session key"] : [])].join(", ")}.`;
    const test: AnswerTest = changed ? { session, sheets: [] } : { ...existing, session, sheets: existing?.sheets ?? [] };
    async function install(pin: Pin) {
      if (await save({ ...saved, pin, tests: { ...saved?.tests, [session.set]: test } })) overview(test, [routed, changed ? updateNote : ""].filter(Boolean).join(" "));
    }
    if (changed && existing && (existing.sheets.length || existing.pending?.length) && saved) {
      const pin = saved.pin;
      return changedTest(existing, [...details, ...(keyChanged ? ["new session key"] : [])].join(", "), keyChanged, () => install(pin), routed);
    }
    const pin = saved?.pin ?? classPin();
    if (pin) return install(pin);
    show(`<h1>Teacher PIN (for your teacher only)</h1><p>${summary(session)}</p>
      ${statusBanner(routed)}
      <p>Your teacher chooses this PIN and keeps it secret. Don't share it with classmates.</p>
      <p>You don't need it to scan sheets or send results.</p>
      <p>It is needed only to replace a changed test that already has scans, remove a test, or clear scans that were sent.</p>
      <form class="stack">${pinField("4-digit PIN", "pin")}${pinField("Repeat PIN", "repeat")}
      ${errorSlot}<button class="primary" type="submit">Save test</button><button type="button" id="cancel">Cancel</button></form>`);
    click("cancel", back);
    handleSubmit(async values => {
      const entered = String(values.get("pin"));
      if (!/^\d{4}$/.test(entered) || entered !== values.get("repeat")) return message("The PIN must be four digits and match Repeat PIN. Enter the same four digits in both boxes.");
      await install(await makePin(entered));
    });
  }

  function changedTest(test: AnswerTest, details: string, keyChanged: boolean, install: () => Promise<void>, routed: string) {
    const count = scanCount(test.sheets.length + (test.pending?.length ?? 0));
    function choose(received = false) {
      show(`<h1>This test changed</h1><p>${summary(test.session)}</p>
        ${statusBanner(routed)}
        <p>${received ? "The teacher confirmed receipt. Tap Use the new test to replace the old test and its scans."
          : `Your teacher changed this test (${escape(details)}) after ${count}. Tap ${test.pending?.length ? "Review scans first" : "Send first"}, or use the new test and discard them.`}</p>
        <div class="stack">${received ? "" : test.pending?.length
          ? '<button id="check-first" class="primary">Review scans first</button>' : '<button id="send-first" class="primary">Send first</button>'}
        <button id="use-new" ${received ? 'class="primary"' : 'class="danger"'}>${received ? "Use the new test" : `Use the new test (discard ${count})`}</button>
        <button id="keep-old">Keep the old test</button></div>`);
      if (!received) click("send-first", () => send(test, keyChanged
        ? "These scans use the old session. Import them in the original Ednovera workspace before using the new test."
        : "These scans use the old settings. Restore those test settings in Ednovera before importing the file.",
      { back: () => choose(), received: () => choose(true) }));
      click("check-first", () => queue(test, next => changedTest(next, details, keyChanged, install, routed)));
      click("use-new", () => {
        if (!saved) return;
        answerPinPrompt(saved.pin, "Teacher PIN needed to replace this test", `Replacing the test removes its ${count} from this phone.`,
          install, () => choose(received));
      });
      click("keep-old", () => overview(test, routed));
    }
    choose();
  }

  function overview(test: AnswerTest, note = "") {
    show(`<button id="back">Back to tests</button><h1>Check answer sheets</h1><p>${summary(test.session)}</p>
      ${note ? `<p class="banner" role="status">${escape(note)}</p>` : ""}
      <p class="banner" role="status">${progress(test)}</p>
      <div class="stack"><button id="begin" class="primary">Scan answer sheets</button>${fourUpEnabled && isFourUpSession(test.session) ? `<button id="begin-four">Scan a 60-item four-up sheet</button><a href="${import.meta.env.BASE_URL}60-item-four-up.pdf" target="_blank" rel="noopener">Open blank four-up PDF</a><p class="quiet">Print at Actual size (100%). Check that the corner-square centers are 88 × 131.5 mm apart.</p>` : ""}
      ${test.pending?.length ? `<button id="checks-list">${checkCount(test.pending.length)}</button>` : ""}
      <button id="send" ${test.sheets.length || test.pending?.length ? "" : "disabled"}>Send to the laptop</button>
      <button id="remove" class="danger">Remove this test</button></div>
      <label class="check-setting"><input type="checkbox" id="review-now" ${saved?.reviewImmediately ? "checked" : ""}> Review flagged sheets right away</label>
      ${errorSlot}<p class="quiet">${masterHelp}</p>${notScanned(test)}`, { updateSafe: true });
    click("back", () => void open());
    click("begin", () => { enableFeedback(); begin(test); });
    click("begin-four", () => begin(test, true));
    click("checks-list", () => queue(test, overview));
    click("send", () => send(test));
    click("remove", () => removeTest(test, "Teacher PIN needed to remove this test", () => overview(test, note)));
    const preference = app.querySelector<HTMLInputElement>("#review-now")!;
    preference.onchange = async () => {
      if (!saved) return;
      preference.disabled = true;
      try { await save({ ...saved, reviewImmediately: preference.checked }); }
      catch (error) {
        preference.checked = Boolean(saved.reviewImmediately);
        message(saveProblem("The phone could not save this setting", error, "tick or untick Review flagged sheets right away again"));
      } finally { preference.disabled = false; }
    };
  }

  let savingFourUp = false;
  function begin(test: AnswerTest, fourUp = false) {
    const { session } = test;
    if (test.sheets.length + (test.pending?.length ?? 0) >= answerSheetLimit) {
      if (test.pending?.length) return queue(test, overview);
      return send(test, "This test has reached 5,000 scans. Send them to the laptop, then clear the test and scan its session code again.");
    }
    if (session.sheet === "PERSONAL") return camera(test);
    const start = (section: string) => fourUp ? beginFourUp(test, section) : camera(test, section, false, undefined,
      `Only scan ${sectionLabel(session, section)}’s sheets for ${session.title.replaceAll(" · ", " ")}.`);
    if (session.sections.length === 1) return start(session.sections[0].i);
    show(`<h1>Which section are you scanning?</h1><p>${summary(session)}</p>
      <div class="stack">${session.sections.map(({ i, l }) => `<button data-section="${i}">${escape(l)}</button>`).join("")}
      <button id="back">Back to test</button></div>`);
    click("back", () => overview(test));
    for (const button of app.querySelectorAll<HTMLButtonElement>("[data-section]")) {
      button.onclick = () => start(button.dataset.section!);
    }
  }

  function beginFourUp(test: AnswerTest, section: string, notice = "") {
    if (!fourUpEnabled || !isFourUpSession(test.session) || !test.session.sections.some(s => s.i === section)) return overview(test);
    const sourceScreen = app.firstElementChild;
    void import("./fourUpScan").then(({ openFourUp }) => {
      if (!sourceScreen?.isConnected || app.hidden) return;
      const duplicate = (row: AnswerSheet) => alreadyScanned(test.sheets, row) || Boolean(test.pending?.some(draft =>
        draft.identity && identityKey(draft.identity) === identityKey(row)));
      openFourUp(test.session, section, duplicate, async row => {
        if (savingFourUp || saved?.tests[test.session.set] !== test || duplicate(row)) {
          throw new Error("This test changed or already has this scan. Return to the test and check the saved scans.");
        }
        if (test.sheets.length + (test.pending?.length ?? 0) >= answerSheetLimit) {
          throw new Error("This test has reached 5,000 scans. Send the saved scans first.");
        }
        savingFourUp = true;
        const next = { ...test, sheets: [...test.sheets, { ...row, id: crypto.randomUUID() }] };
        try {
          if (!(await saveTest(next))) throw new Error("The scan could not be saved.");
        } finally { savingFourUp = false; }
        beginFourUp(next, section, "Confirmed and saved. Open the camera to scan the next sheet.");
      }, () => overview(saved?.tests[test.session.set] ?? test), notice);
    }).catch(() => {
      if (sourceScreen?.isConnected) message("The four-up reader could not open. No answers were saved.");
    });
  }

  function saveTest(test: AnswerTest) {
    return saved && save({ ...saved, tests: { ...saved.tests, [test.session.set]: test } });
  }

  function camera(initial: AnswerTest, section?: string, waitForSwap = false, recent?: RecentScan, notice = "") {
    let test = initial;
    const { session } = test;
    const label = sectionLabel(session, section);
    const expected: SheetConfig = { items: session.items, choices: session.choices, kind: session.sheet };
    const geometry = sheetGeometry(session.paperVersion);
    show(`<button id="back">Back to test</button><h1>Scan answer sheet</h1>
      ${sessionBanner(session, section)}
      <p class="quiet">${summary(session)}${label && session.sheet !== "MASTER" ? `<br>${escape(label)}` : ""}</p>
      ${statusBanner(notice)}
      <p id="scan-count" class="banner" role="status">${progress(test)}</p>
      <div id="camera-view" class="sheet-camera"><video class="sheet-video" autoplay muted playsinline aria-label="Camera preview"></video><span aria-hidden="true"></span></div>
      <div id="scan-confirmation" class="scan-confirmation" role="status" hidden></div>
      <p id="hint" class="quiet" role="status">Keep all four corner squares visible.</p>
      <progress id="capture-progress" class="sheet-progress" aria-label="Hold steady for automatic capture" max="${steadyTimeMs}" value="0" hidden></progress>${errorSlot}
      <div class="actions"><button id="capture" class="primary" disabled>Take photo</button>
      <label class="choose-photo">Use camera app<input id="camera-app-photo" type="file" accept="image/*" capture="environment" aria-describedby="camera-app-help"></label>
      <button id="light" hidden aria-pressed="false">Light</button></div>
      <p id="camera-app-help" class="quiet">Clearer photos in dim light. One extra tap per sheet.</p>
      <div class="actions"><button id="done">Finish scanning</button><button id="undo" hidden>Undo last scan</button></div>
      <div id="scan-roster">${notScanned(test)}</div>
      <details class="qr-diagnostics"><summary>Having trouble?</summary><dl>
        <dt>Photo source</dt><dd id="sheet-photo-source">Waiting for a photo</dd>
        <dt>Photo size</dt><dd id="sheet-photo-size">—</dd>
        <dt>Capture and read</dt><dd id="sheet-photo-time">—</dd>
      </dl></details>`);
    const viewport = app.querySelector<HTMLElement>("#camera-view")!;
    const guide = viewport.querySelector("span")!;
    const video = viewport.querySelector("video")!;
    const shutter = app.querySelector<HTMLButtonElement>("#capture")!;
    const picker = app.querySelector<HTMLInputElement>("#camera-app-photo")!;
    const sourceText = app.querySelector<HTMLElement>("#sheet-photo-source")!;
    const sizeText = app.querySelector<HTMLElement>("#sheet-photo-size")!;
    const timeText = app.querySelector<HTMLElement>("#sheet-photo-time")!;
    const hint = app.querySelector<HTMLElement>("#hint")!;
    const bar = app.querySelector<HTMLProgressElement>("#capture-progress")!;
    const count = app.querySelector<HTMLElement>("#scan-count")!;
    const confirmation = app.querySelector<HTMLElement>("#scan-confirmation")!;
    const roster = app.querySelector<HTMLElement>("#scan-roster")!;
    const light = app.querySelector<HTMLButtonElement>("#light")!;
    const undo = app.querySelector<HTMLButtonElement>("#undo")!;
    const auto = createAutoCapture();
    const watch = createSheetWatch();
    let capturing = false;
    let lastCheck: Promise<unknown> | undefined;
    let preview: ReturnType<typeof startCameraFrames> | undefined;
    let previewGeneration = 0;
    let worker: ReturnType<typeof openSheetPreviewWorker> | undefined;
    let active = true, autoAvailable = true, busy = false, picking = false;
    let cooldown = 0, firstGoodAt: number | undefined;
    let signature: number[] | undefined, capturedSignature: number[] | undefined;
    let differentFrames = 0;
    let toggleLight: (() => Promise<boolean>) | undefined;
    let last: RecentScan | undefined;
    let undoTimer: ReturnType<typeof setTimeout> | undefined;
    let pickerTimer: ReturnType<typeof setTimeout> | undefined;

    function updateGuide(config = expected) {
      const { width, height } = config.version === undefined ? geometry : sheetGeometry(config.version);
      const bounds = video.getBoundingClientRect();
      if (!video.videoWidth || !bounds.width) return;
      const scale = Math.min(bounds.width / video.videoWidth, bounds.height / video.videoHeight);
      const w = video.videoWidth * scale, h = video.videoHeight * scale;
      const ratio = (w > h) === (width > height) ? width / height : height / width;
      const guideWidth = Math.min(w * 0.92, h * 0.88 * ratio);
      guide.style.width = `${guideWidth}px`;
      guide.style.height = `${guideWidth / ratio}px`;
      guide.hidden = false;
    }
    guide.hidden = true;
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => updateGuide()) : undefined;
    observer?.observe(video);
    video.onloadedmetadata = () => updateGuide();

    function startPreview() {
      if (preview || !active) return;
      const generation = ++previewGeneration;
      viewport.hidden = false;
      autoAvailable = true;
      preview = startCameraFrames(video, (frame, capturedAt) => inspect(frame, capturedAt, generation), () => {
        worker?.stop();
        shutter.disabled = light.hidden = viewport.hidden = bar.hidden = true;
        hint.textContent = "The camera could not open. Allow camera access and reopen Scan answer sheets, or tap Use camera app.";
      }, () => autoAvailable && !picking && (!busy || capturing), controls => {
        toggleLight = controls.light;
        light.hidden = !toggleLight;
        light.setAttribute("aria-pressed", "false");
      });
    }

    function stopPreview() {
      previewGeneration++;
      preview?.stop();
      preview = undefined;
      worker?.stop();
      worker = undefined;
      toggleLight = undefined;
      shutter.disabled = light.hidden = guide.hidden = bar.hidden = true;
    }

    async function inspect(frame: ImageData, capturedAt: number, generation: number) {
      const { width, height } = frame;
      let check;
      try {
        worker ??= openSheetPreviewWorker(expected);
        const checking = worker.inspect(frame);
        lastCheck = checking;
        check = await checking;
      } catch { /* Keep the manual shutter available without a worker. */ }
      if (!active || generation !== previewGeneration || picking || !video.srcObject) return;
      // The preview keeps watching for a sheet change while a photo is being taken.
      if (check && (!busy || capturing)) watch.observe(check);
      if (busy) return;
      if (!check) {
        worker?.stop();
        autoAvailable = false;
        bar.hidden = true;
        shutter.disabled = false;
        hint.textContent = "Auto capture is unavailable. Fit all four corners, then tap Take photo.";
        return;
      }
      const { ready, moved, steadyForMs } = auto.update(check, width, height, capturedAt);
      shutter.disabled = !check.ok && !check.cornersFound;
      if (!check.ok || moved) {
        waitForSwap = false;
        firstGoodAt = undefined;
      }
      if (check.ok) {
        signature = check.signature;
        if (waitForSwap && capturedSignature && signature && changedSheetSignature(capturedSignature, signature)) differentFrames++;
        else differentFrames = 0;
        if (differentFrames >= 2) {
          waitForSwap = false;
          firstGoodAt = undefined;
          auto.reset();
          return;
        }
        updateGuide({ ...check.config, version: check.config.version ?? 1 });
      }
      bar.hidden = !check.ok || moved || waitForSwap;
      bar.value = steadyForMs;
      light.classList.toggle("primary", !check.ok && (check.reason === "dark" || check.reason === "shadow"));
      const text = check.ok ? waitForSwap ? "Slide this sheet out and place the next one in the frame."
        : moved ? "Hold still again, or tap Take photo." : "Hold still, or tap Take photo."
        : check.config && check.reason === "sheet-mismatch" ? sheetMismatchMessage(session, check.config) : check.message;
      if (hint.textContent !== text) hint.textContent = text;
      if (check.ok && !waitForSwap) firstGoodAt ??= capturedAt;
      // Not awaited: the preview must keep running while the photo is taken.
      if (ready && !waitForSwap && capturedAt >= cooldown) void takePhoto(true);
    }
    startPreview();
    setCamera(() => {
      active = false;
      stopPreview();
      observer?.disconnect();
      clearTimeout(undoTimer);
      clearTimeout(pickerTimer);
      window.removeEventListener("focus", onPickerReturn);
    });

    function update() {
      count.textContent = progress(test);
      const details = roster.querySelector("details")!;
      const expanded = details.open;
      roster.innerHTML = notScanned(test);
      roster.querySelector("details")!.open = expanded;
    }

    function retry(text: string) {
      message(text);
      cooldown = performance.now() + 900;
      auto.reset();
      firstGoodAt = undefined;
    }

    function showRecent(scan: RecentScan) {
      const status = `${scan.clean ? "✓ " : ""}${scan.status}`;
      if (session.sheet === "MASTER") confirmation.innerHTML = `${masterName(session, scan.identity)}<span>${escape(status)}</span>`;
      else confirmation.textContent = status;
      confirmation.classList.toggle("scan-complete", scan.clean);
      confirmation.hidden = false;
      last = scan;
      clearTimeout(undoTimer);
      undo.hidden = false;
      undoTimer = setTimeout(() => { undo.hidden = true; }, Math.max(0, scan.expires - performance.now()));
    }
    if (recent) showRecent(recent);

    function finishBatch() {
      if (busy) return;
      if (test.pending?.length) queue(test, overview);
      else overview(test);
    }

    click("back", finishBatch);
    click("done", finishBatch);
    click("light", async () => {
      if (!toggleLight || busy) return;
      light.disabled = true;
      try { light.setAttribute("aria-pressed", String(await toggleLight())); }
      catch { message("The light could not turn on. Move to a brighter spot."); }
      finally { light.disabled = false; }
    });
    click("undo", async () => {
      if (!last || busy || performance.now() > last.expires) return;
      busy = true;
      const scan = last;
      const { previous } = scan;
      try {
        if (await saveTest(previous)) {
          test = previous;
          last = undefined;
          undo.hidden = true;
          confirmation.textContent = "Last scan undone.";
          update();
        }
      } catch (error) {
        showRecent({ ...scan, expires: performance.now() + undoWindow });
        message(saveProblem("The phone kept the last scan and could not undo it", error, "tap Undo last scan again"));
      }
      finally { busy = false; }
    });

    async function takePhoto(automatic: boolean) {
      const current = preview;
      if (busy || picking || !current) return;
      busy = capturing = true;
      const sheetAtStart = watch.current();
      let sheets: readonly [number, number] = [sheetAtStart, sheetAtStart];
      // Marks the end of the photos: a sheet change after this cannot split a pair already taken.
      async function taken() {
        await lastCheck?.catch(() => undefined);
        capturing = false;
        sheets = [sheetAtStart, watch.current()];
      }
      picker.disabled = shutter.disabled = true;
      hint.textContent = "Taking photo…";
      bar.hidden = true;
      const started = performance.now();
      let still: Awaited<ReturnType<typeof readPhotoRaster>> | undefined;
      try {
        const native = await current.takeStill(automatic);
        if (!active || preview !== current) return;
        let shot: SheetRaster | undefined;
        let second: SecondReading | undefined;
        let source = "Full-resolution still";
        if ("photos" in native) {
          await taken();
          try {
            // Decode the second still first so only one native-size raster is needed at a time.
            if (native.photos[1]) {
              const other = await readPhotoRaster(native.photos[1]);
              try { second = secondReading(other); } finally { other.release(); }
            }
            if (!active || preview !== current) return;
            still = await readPhotoRaster(native.photos[0]);
            shot = still;
          } catch { source = "Video frame · still could not be opened"; }
        } else {
          source = native.fallback === "unavailable" ? "Video frame · still capture unavailable" : "Video frame · still capture failed";
        }
        if (!active || preview !== current) return;
        if (!shot) {
          if (automatic) {
            capturing = true;
            const frames = await current.capturePair();
            await taken();
            if (frames) {
              shot = { frame: frames[0] };
              second = secondReading({ frame: frames[1] });
            }
          } else {
            const frame = current.capture(2200);
            if (frame) shot = { frame };
          }
        }
        if (!active || preview !== current) return;
        if (!shot) {
          sourceText.textContent = source;
          sizeText.textContent = "—";
          return retry("The camera paused. Hold still, tap Take photo, or use the camera app.");
        }
        capturing = false;
        showPhotoSource(source, shot);
        await process(shot, automatic && second ? { ...second, sheets } : undefined);
      } catch { if (active) retry("The phone could not read or save this scan. Hold the sheet still and tap Take photo, or tap Use camera app."); }
      finally {
        still?.release();
        timeText.textContent = `${Math.round(performance.now() - started)} ms`;
        busy = capturing = false;
        picker.disabled = false;
        if (active && !autoAvailable) shutter.disabled = !video.srcObject;
      }
    }

    function secondReading({ frame, original }: SheetRaster): SecondReading {
      const { width, height } = original ?? frame;
      return { result: readSheet(frame, expected, false, original), width, height };
    }

    function showPhotoSource(source: string, { frame, original }: SheetRaster) {
      const { width, height } = original ?? frame;
      sourceText.textContent = source;
      sizeText.textContent = `${width} × ${height}`;
    }

    function readingProblem(result: ReadResult) {
      return differentTestMessage(session, result.qr, Object.values(saved?.tests ?? {}).map(({ session }) => session))
        ?? (!result.ok ? result.config && result.reason === "sheet-mismatch"
          ? sheetMismatchMessage(session, result.config, result.qr) : result.message : undefined);
    }

    async function process({ frame, original }: SheetRaster, second?: SecondReading & { sheets: readonly [number, number] },
      cameraApp = false) {
      bar.hidden = true;
      const first = readSheet(frame, expected, true, original);
      if (!first.ok) return retry(readingProblem(first) ?? first.message);
      if (readingProblem(first)) return retry(readingProblem(first)!);
      let result = first;
      if (second) {
        const other = second.result;
        if (!other.ok) return retry(readingProblem(other) ?? other.message);
        if (readingProblem(other)) return retry(readingProblem(other)!);
        const { width, height } = original ?? frame;
        const agreed = second.width === width && second.height === height
          ? agreeOnReading(first, other, width, height, second.sheets) : undefined;
        if (!agreed) return retry("The sheet moved or changed between photos. Hold the same sheet still for a moment.");
        result = agreed;
      }
      const match = matchLearner(session, result, section);
      if (match.kind === "other-test") return;
      const items = prepareReview(result.items);
      const crops: AnswerDraft["crops"] = {};
      await Promise.all(items.map(async (item, index) => {
        if (!item.pending || !result.rows?.[index]) return;
        const crop = await rowCrop(original ?? frame, result.rows[index]);
        if (crop) crops[index] = crop;
      }));
      if (!active) return;
      const draft: AnswerDraft = { id: crypto.randomUUID(), position: test.sheets.length + (test.pending?.length ?? 0), section, items, crops,
        ...(cameraApp ? { cameraApp: true as const } : {}),
        ...(match.kind === "matched" ? { identity: learnerIdentity(session, match.learner) }
          : { reason: match.message, unmatched: match.unmatched }) };
      const paper = paperMismatchMessage(session, result.config);
      if (paper) {
        show(`<h1>Paper size changed</h1><p role="alert">${escape(paper)}</p>${errorSlot}
          <div class="stack"><button id="use-sheet" class="primary">Use this sheet</button>
          <button id="discard">Discard this scan</button></div>`);
        const use = app.querySelector<HTMLButtonElement>("#use-sheet")!;
        use.onclick = async () => {
          if (use.disabled) return;
          use.disabled = true;
          try { await identified(draft); }
          catch (error) { message(saveProblem("The phone could not save this scan", error, "tap Use this sheet again")); }
          finally { use.disabled = false; }
        };
        click("discard", () => { if (!use.disabled) camera(test, section, true); });
        return;
      }
      await identified(draft, Boolean(second));
    }

    async function identified(draft: AnswerDraft, automatic = false) {
      const identity = draft.identity;
      if (identity && (alreadyScanned(test.sheets, identity) || test.pending?.some(item => item.identity &&
          identityKey(item.identity) === identityKey(identity)))) {
        if (session.sheet !== "MASTER") return duplicate(() => record(draft, automatic), () => camera(test, section, true));
        const number = "k" in identity ? classNumber(identity.k) : "";
        return sameNumber(session, identity, {
          keep: () => camera(test, section, true, undefined, "Kept the first scan. The new scan was not saved."),
          replace: () => record(draft, automatic, { replace: true }),
          skip: () => record({ ...draft, identity: undefined, unmatched: undefined,
            reason: `Another scan already has class number ${number}. Check the paper, then choose the learner or discard this scan.` },
          automatic, { later: true }),
        });
      }
      await record(draft, automatic);
    }

    async function record(captured: AnswerDraft, automatic: boolean, { replace = false, later = false } = {}) {
      const before = test;
      const key = replace && captured.identity ? identityKey(captured.identity) : undefined;
      const base = key === undefined ? test : removeCaptures(test, capture => captureKey(capture) === key);
      const draft = { ...captured, position: base.sheets.length + (base.pending?.length ?? 0) };
      const a = reviewedAnswers(draft.items);
      const needsReview = a === undefined || !draft.identity;
      const savedDraft = draft.cameraApp ? { ...draft, crops: {} } : draft;
      const updated = needsReview ? { ...base, pending: [...base.pending ?? [], savedDraft] }
        : { ...base, sheets: [...base.sheets, { ...draft.identity!, a, id: draft.id }] };
      if (!(await saveTest(updated))) return;
      if (needsReview && draft.cameraApp && Object.keys(draft.crops).length) cameraAppCrops.set(draft.id, draft.crops);
      test = updated;
      const read = draft.items.filter(item => !item.pending).length;
      const learner = draftLearner(test, draft);
      const checks = draft.items.length - read;
      const counts = `${read}/${draft.items.length} read · ${checks} to check`;
      const status = session.sheet === "MASTER"
        ? `${counts}${replace ? " · Replaced the earlier scan" : ""}${later ? " · Set aside to check" : ""}`
        : `${learner?.n ?? "Choose the learner"} · ${counts}`;
      if (automatic && active && firstGoodAt !== undefined) {
        performance.measure("sheet-auto-capture", { start: firstGoodAt, end: performance.now() });
      }
      const recentScan: RecentScan = { previous: before, identity: draft.identity, status, clean: !needsReview,
        expires: performance.now() + undoWindow };
      // After an immediate check of a master sheet, show whose sheet was saved, with the same way back.
      const resume = (next: AnswerTest) => {
        const sheet = next.sheets.find(item => item.id === draft.id);
        camera(next, section, true, session.sheet === "MASTER" && sheet
          ? { previous: before, identity: sheet, status: "Checked and saved", clean: true, expires: performance.now() + undoWindow }
          : undefined);
      };
      if (needsReview && !later && (saved?.reviewImmediately || !automatic && !draft.identity)) {
        return openDraft(test, savedDraft, resume, recentScan.expires);
      }
      if (test.sheets.length + (test.pending?.length ?? 0) >= answerSheetLimit) return test.pending?.length ? queue(test, overview) : begin(test);
      if (!needsReview) {
        try { confirmScan(); } catch { /* Keep the confirmation visible if the phone blocks sound or vibration. */ }
      }
      if (!active) return camera(test, section, true, recentScan);
      waitForSwap = true;
      capturedSignature = draft.cameraApp ? undefined : signature;
      differentFrames = 0;
      firstGoodAt = undefined;
      message("");
      showRecent(recentScan);
      update();
    }

    click("capture", () => void takePhoto(false));
    picker.onclick = () => {
      picking = true;
      auto.reset();
      firstGoodAt = undefined;
      stopPreview();
    };
    function cancelPicker() {
      if (!picking || !active) return;
      picking = false;
      startPreview();
    }
    function onPickerReturn() {
      if (!picking) return;
      clearTimeout(pickerTimer);
      // Older browsers may return focus without firing the file input's cancel event.
      pickerTimer = setTimeout(() => { if (!document.hidden && !picker.files?.length) cancelPicker(); }, 300);
    }
    window.addEventListener("focus", onPickerReturn);
    picker.oncancel = cancelPicker;
    picker.onchange = async () => {
      picking = false;
      clearTimeout(pickerTimer);
      const file = picker.files?.[0];
      picker.value = "";
      if (!file) { startPreview(); return; }
      if (busy) return;
      busy = true;
      picker.disabled = true;
      stopPreview();
      auto.reset();
      firstGoodAt = undefined;
      hint.textContent = "Reading the photo…";
      message("");
      const started = performance.now();
      let photo: Awaited<ReturnType<typeof readPhotoRaster>> | undefined;
      try {
        photo = await readPhotoRaster(file);
        if (!active) return;
        showPhotoSource("Camera app photo", photo);
        await process(photo, undefined, true);
      } catch { if (active) retry("The phone could not open or save this photo. Tap Use camera app to try again."); }
      finally {
        photo?.release();
        timeText.textContent = `${Math.round(performance.now() - started)} ms`;
        busy = false;
        picker.disabled = false;
        startPreview();
      }
    };
  }

  function duplicate(keep: () => Promise<void>, discard: () => void) {
    show(`<h1>Scan already found</h1><p>This learner already has a scan. Tap Keep both to choose on the laptop, or tap Discard this new scan.</p>
      ${errorSlot}<div class="stack"><button id="keep" class="primary">Keep both</button><button id="discard">Discard this new scan</button></div>`);
    const button = app.querySelector<HTMLButtonElement>("#keep")!;
    button.onclick = async () => {
      if (button.disabled) return;
      button.disabled = true;
      try { await keep(); }
      catch (error) { message(saveProblem("The phone could not save this scan", error, "tap Keep both again")); }
      finally { button.disabled = false; }
    };
    click("discard", () => { if (!button.disabled) discard(); });
  }

  // Master sheets name a learner only by class number, so a repeat may be another learner's paper.
  function sameNumber(session: AnswerSession, identity: SheetIdentity, choices: DuplicateChoices) {
    const learner = learnerFor(session, identity);
    const who = "k" in identity ? `${learner ? "Learner" : "Class number"} ${classNumber(identity.k)}${learner ? ` (${learner.n})` : ""}` : "This learner";
    show(`<h1>Scan already found</h1>${sessionBanner(session, "s" in identity ? identity.s : undefined)}
      <p>${escape(who)} already has a scan for this test. Is this a different paper? Keep the first / Use this one / Skip.</p>
      <p class="quiet">Keep the first drops this new scan. Use this one replaces the earlier scan, and you can undo it. Skip leaves this paper in the scans to check.</p>
      ${errorSlot}<div class="stack"><button id="keep" class="primary">Keep the first</button><button id="replace">Use this one</button>
      <button id="skip">Skip</button></div>`);
    const buttons = [...app.querySelectorAll<HTMLButtonElement>(".stack button")];
    for (const button of buttons) button.onclick = async () => {
      if (button.disabled) return;
      for (const item of buttons) item.disabled = true;
      try { await choices[button.id as keyof DuplicateChoices](); }
      catch (error) { message(saveProblem("The phone could not save your choice", error, `tap ${button.textContent} again`)); }
      finally { for (const item of buttons) item.disabled = false; }
    };
  }

  function replaced(before: AnswerTest, after: AnswerTest, identity: SheetIdentity, back: (next: AnswerTest) => void) {
    show(`<h1>Earlier scan replaced</h1>${sessionBanner(after.session, "s" in identity ? identity.s : undefined)}
      <div class="scan-confirmation">${masterName(after.session, identity)}</div>
      ${errorSlot}<div class="stack"><button id="continue" class="primary">Continue</button><button id="undo">Undo</button></div>`);
    click("continue", () => back(after));
    click("undo", async () => {
      try { if (await saveTest(before)) back(before); }
      catch (error) { message(saveProblem("The phone could not undo the replacement", error, "tap Undo again")); }
    });
  }

  function draftLearner(test: AnswerTest, draft: AnswerDraft) {
    return draft.identity && test.session.learners.find(learner => identityKey(learnerIdentity(test.session, learner)) === identityKey(draft.identity!));
  }

  function queue(test: AnswerTest, back: (next: AnswerTest) => void) {
    const pending = test.pending ?? [];
    if (!pending.length) return back(test);
    show(`<h1>${checkCount(pending.length)}</h1><p class="banner" role="status">${progress(test)}</p>
      <ul class="rows" aria-label="Scans to check">${pending.map(draft => `<li><button class="row" data-draft="${draft.id}">
        <span><strong>${escape(draftLearner(test, draft)?.n ?? "Choose the learner")}</strong><br><small>${draft.items.filter(item => item.pending).length} items to check</small></span></button></li>`).join("")}</ul>
      <div class="actions"><button id="resume">Scan more sheets</button><button id="back">Back to test</button></div>`);
    click("back", () => back(test));
    click("resume", () => begin(test));
    for (const button of app.querySelectorAll<HTMLButtonElement>("[data-draft]")) {
      button.onclick = () => openDraft(test, pending.find(draft => draft.id === button.dataset.draft)!, next => queue(next, back));
    }
  }

  function openDraft(test: AnswerTest, draft: AnswerDraft, back: (next: AnswerTest) => void, canUndoUntil = 0) {
    function showUndoLabel() {
      const button = app.querySelector<HTMLButtonElement>("#discard")!;
      if (canUndoUntil > performance.now()) {
        button.textContent = "Undo last scan";
        setTimeout(() => { button.textContent = "Discard this scan"; }, canUndoUntil - performance.now());
      }
    }
    // Set when the teacher chose "Use this one" for a class number that already has a scan.
    let replacing: string | undefined;
    function discard() { return store(); }
    function finish(identity: SheetIdentity, answers: string) {
      return store({ ...identity, a: answers, id: draft.id });
    }
    async function store(sheet?: AnswerTest["sheets"][number]) {
      const replacement = sheet && replacing === identityKey(sheet);
      const base = replacement ? removeCaptures(test, capture => capture.id !== draft.id && captureKey(capture) === replacing) : test;
      const { position } = base.pending?.find(item => item.id === draft.id) ?? draft;
      const remaining = base.pending?.filter(item => item.id !== draft.id) ?? [];
      const sheets = [...base.sheets];
      if (sheet) {
        const earlierPending = remaining.filter(item => item.position < position).length;
        sheets.splice(position - earlierPending, 0, sheet);
      }
      const pending = sheet ? remaining : remaining.map(item => item.position > position
        ? { ...item, position: item.position - 1 } : item);
      const updated = { ...base, pending, sheets };
      if (!(await saveTest(updated))) return;
      if (replacement) return replaced(test, updated, sheet, back);
      back(updated);
    }
    if (draft.identity) return review(draft, draft.identity, finish, discard);

    show(`<h1>Choose the learner</h1>${sessionBanner(test.session, draft.section)}<p>${escape(draft.reason ?? "Choose the learner for this sheet.")}</p>
      <p class="banner" role="status">${draft.items.filter(item => item.pending).length} items on this sheet to check</p>
      <label>Search learners<input id="search" type="search" autocomplete="off"></label>
      <ul id="learners" class="rows" aria-label="Learners"></ul>${errorSlot}
      <div class="stack">${draft.unmatched ? '<button id="unmatched">Send unmatched</button>' : ""}
      <button id="discard">Discard this scan</button><button id="back">Review later</button></div>`);
    const search = app.querySelector<HTMLInputElement>("#search")!;
    const list = app.querySelector<HTMLElement>("#learners")!;
    const roster = test.session.learners.filter(learner => !draft.section || learner.s === draft.section);
    const names = new Map(test.session.sections.map(({ i, l }) => [i, l]));
    function choose(identity: SheetIdentity, retryLabel: string) {
      async function use() {
        const a = reviewedAnswers(draft.items);
        if (a === undefined) return review({ ...draft, identity }, identity, finish, discard);
        await finish(identity, a);
      }
      if (alreadyScanned(test.sheets, identity) || test.pending?.some(item => item.id !== draft.id && item.identity
        && identityKey(item.identity) === identityKey(identity))) {
        if (test.session.sheet !== "MASTER") return duplicate(use, () => openDraft(test, draft, back));
        return sameNumber(test.session, identity, {
          keep: discard,
          replace: () => { replacing = identityKey(identity); return use(); },
          skip: () => back(test),
        });
      }
      replacing = undefined;
      void guarded(use, retryLabel);
    }
    function filter() {
      const query = search.value.trim().toLocaleLowerCase();
      list.replaceChildren();
      for (const learner of roster) {
        const label = names.get(learner.s) ?? "";
        if (!`${learner.n} ${learner.k} ${label}`.toLocaleLowerCase().includes(query)) continue;
        const row = document.createElement("li");
        const button = document.createElement("button");
        button.className = "row";
        button.innerHTML = `<span><strong>${escape(learner.n)}</strong><br><small>${learner.k} · ${escape(label)}</small></span>`;
        button.onclick = () => choose(learnerIdentity(test.session, learner), learner.n);
        row.append(button);
        list.append(row);
      }
      if (!list.childElementCount) list.innerHTML = "<li>No learners match your search. Clear the search or enter a different name or number.</li>";
    }
    search.oninput = filter;
    filter();
    showUndoLabel();
    click("discard", () => void guarded(discard, app.querySelector("#discard")!.textContent || "Discard this scan"));
    click("back", () => back(test));
    if (draft.unmatched) click("unmatched", () => choose(draft.unmatched!, "Send unmatched"));

    async function guarded(action: () => Promise<void>, retryLabel: string) {
      if (app.getAttribute("aria-busy") === "true") return;
      app.setAttribute("aria-busy", "true");
      try { await action(); }
      catch (error) { message(saveProblem("The phone could not save this change", error, `tap "${retryLabel}" again`)); }
      finally { app.removeAttribute("aria-busy"); }
    }

    function review(selected: AnswerDraft, identity: SheetIdentity, commit: typeof finish, remove: typeof discard) {
      const reviewItems = selected.items.map(item => ({ ...item }));
      const choices = LETTERS.slice(0, test.session.choices);
      const learner = draftLearner(test, selected);
      const checks = reviewItems.filter(item => item.pending).length;
      const crops = selected.cameraApp ? cameraAppCrops.get(selected.id) : selected.crops;
      const urls = new Map(Object.entries(crops ?? {}).map(([index, blob]) => [Number(index), URL.createObjectURL(blob)]));
      show(`<h1>${escape(learner?.n ?? "Unmatched sheet")}</h1>
        ${sessionBanner(test.session, selected.section)}
        ${test.session.sheet === "MASTER" && "k" in identity ? `<p class="master-number">Class number ${classNumber(identity.k)}</p>` : ""}
        <p class="banner" role="status">${progress(test)} · ${checks} ${checks === 1 ? "item" : "items"} on this sheet to check</p>
        ${selected.cameraApp && checks && !crops ? '<p class="quiet">The row photos are available until this page closes. Use the paper sheet to check these answers.</p>' : ""}
        <div id="checks">${reviewItems.map((item, index) => item.pending ? `<fieldset class="panel answer-check" data-item="${index}">
          <legend>Item ${index + 1}${item.answer === "*" ? " · Double mark" : ""}</legend>
          ${urls.has(index) ? `<img class="answer-crop" alt="Photo of answer row ${index + 1}" src="${escape(urls.get(index)!)}">` : ""}
          <div class="answer-choices">${choices.map(choice => `<button data-choice="${choice}">${choice}</button>`).join("")}
          <button data-choice="-">Blank</button><button data-choice="*">Double mark</button></div></fieldset>` : "").join("")}</div>
        ${errorSlot}<div class="sticky actions"><button class="primary" id="next" ${checks ? "disabled" : ""}>Save checked sheet</button>
        <button id="later">Review later</button><button id="discard">Discard this scan</button></div>`);
      setCamera(() => urls.forEach(url => URL.revokeObjectURL(url)));
      showUndoLabel();
      const next = app.querySelector<HTMLButtonElement>("#next")!;
      const rows = app.querySelector<HTMLElement>("#checks")!;
      for (const button of rows.querySelectorAll<HTMLButtonElement>("[data-choice]")) button.onclick = () => {
        const row = button.closest<HTMLFieldSetElement>("[data-item]")!;
        resolveItem(reviewItems[Number(row.dataset.item)], button.dataset.choice as Answer);
        row.remove();
        next.disabled = reviewedAnswers(reviewItems) === undefined;
        (rows.querySelector("button") ?? next).focus({ preventScroll: true });
      };
      click("next", () => {
        const a = reviewedAnswers(reviewItems);
        if (a !== undefined) void guarded(() => commit(identity, a), next.textContent || "Save checked sheet");
      });
      click("later", () => back(test));
      click("discard", () => void guarded(remove, app.querySelector("#discard")!.textContent || "Discard this scan"));
    }
  }

  function reviewBeforeSending(test: AnswerTest, note: string, continuation?: SendContinuation) {
    show(`<h1>Send to the laptop</h1><p>${summary(test.session)}</p>
      ${statusBanner(note)}<p class="banner" role="status">${reviewCount(test.pending!.length)}</p>
      <div class="stack"><button id="review-first" class="primary">Review scans first</button>
      ${test.sheets.length ? '<button id="send-without">Send without them</button>' : ""}
      <button id="cancel">${continuation ? "Back to test update" : "Back to test"}</button></div>`);
    click("review-first", () => queue(test, next => next.pending?.length ? overview(next) : send(next, note, continuation)));
    click("send-without", () => send(test, note, continuation, true));
    click("cancel", continuation?.back ?? (() => overview(test)));
    app.querySelector<HTMLButtonElement>("#review-first")!.focus({ preventScroll: true });
  }

  function send(test: AnswerTest, note = "", continuation?: SendContinuation, withoutPending = false) {
    const left = test.pending?.length ?? 0;
    if (left && !withoutPending) return reviewBeforeSending(test, note, continuation);
    const back = continuation?.back ?? (() => overview(test));
    // Exactly the scans in this file. Only these can be cleared after the teacher confirms receipt.
    const batch = new Set(test.sheets.map(sheet => sheet.id));
    show(`<h1>Send to the laptop</h1><p>${summary(test.session)}</p>
      <p>${test.sheets.length} ${test.sheets.length === 1 ? "scan" : "scans"} in the encrypted answers file.</p>
      ${statusBanner(note)}
      ${left ? `<p class="banner" role="status">${scanCount(left)} still to check ${left === 1 ? "is" : "are"} not in this file. ${left === 1 ? "It stays" : "They stay"} on this phone to review and send later.</p>` : ""}${errorSlot}
      <div class="stack"><button class="primary" id="share">Share file</button><button id="download">Save file</button>
      <button id="copy">Copy text</button><button id="cancel">${continuation ? "Back to test update" : "Back to test"}</button></div>`);
    const share = app.querySelector<HTMLButtonElement>("#share")!;
    let attachment: File;
    let text: string;
    try {
      text = answersText(encryptAnswers(test.session, test.sheets));
      attachment = new File([text], `answers-${test.session.set}-${today()}.txt`, { type: "text/plain" });
    } catch {
      message("The phone could not create the answers file. Go back and reopen Send to the laptop.");
      for (const button of app.querySelectorAll<HTMLButtonElement>(".stack button:not(#cancel)")) button.disabled = true;
      click("cancel", back);
      return;
    }
    const buttons = [...app.querySelectorAll<HTMLButtonElement>(".stack button:not(#cancel)")];
    const shareData = { files: [attachment] };
    const canShare = !!navigator.share && navigator.canShare?.(shareData) === true;
    share.disabled = !canShare;
    if (!canShare) message("This browser can’t share files directly. Use Save file or Copy text.");
    async function transfer(action: () => void | Promise<void>, failure: string) {
      if (buttons.some(button => button.disabled && button !== share)) return;
      for (const button of buttons) button.disabled = true;
      try {
        await action();
        if (app.contains(share)) receipt(test, batch, note, continuation);
      } catch (error) {
        if (app.contains(share) && !(error instanceof Error && error.name === "AbortError")) message(failure);
      } finally {
        for (const button of buttons) button.disabled = false;
        share.disabled = !canShare;
      }
    }
    click("share", () => void transfer(() => navigator.share(shareData), "The phone could not share the file. Tap Save file or Copy text."));
    click("download", () => void transfer(() => {
      const link = document.createElement("a");
      const url = URL.createObjectURL(attachment);
      link.href = url;
      link.download = attachment.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }, "The phone could not save the file. Tap Save file again or Copy text."));
    click("copy", () => void transfer(() => navigator.clipboard.writeText(text), "The phone could not copy the text. Tap Save file."));
    click("cancel", back);
  }

  function receipt(test: AnswerTest, batch: ReadonlySet<string>, note: string, continuation?: SendContinuation) {
    show(`<h1>Did the teacher receive it?</h1><p>Answers read — the scores will appear on the teacher's laptop.</p>
      <p>${continuation ? "Check that the old answers file reached the laptop before updating this test."
        : "Check that the answers file reached the laptop before clearing this test."}</p>
      <div class="stack"><button class="primary" id="yes">Yes</button><button id="no">Not yet</button></div>`);
    // A changed test is only sent from here with nothing left to check, so its receipt covers every scan.
    click("yes", continuation?.received ?? (() => afterReceipt(test, batch)));
    click("no", () => send(test, note, continuation, true));
  }

  function afterReceipt(test: AnswerTest, batch: ReadonlySet<string>) {
    const current = saved?.tests[test.session.set] ?? test;
    const rest = removeCaptures(current, capture => !("items" in capture) && batch.has(capture.id));
    const left = rest.sheets.length + (rest.pending?.length ?? 0);
    const sent = current.sheets.length + (current.pending?.length ?? 0) - left;
    const label = left ? `Clear the ${scanCount(sent)} sent from the phone` : "Clear this test from the phone";
    show(`<h1>Answers received</h1><p>${summary(current.session)}</p>
      ${left ? `<p class="banner" role="status">${scanCount(left)} ${left === 1 ? "was" : "were"} not in that file. Clearing keeps ${left === 1 ? "it" : "them"} on this phone.</p>` : ""}${errorSlot}
      <div class="stack"><button id="clear" class="danger">${label}</button>
      <button id="keep">Keep this test</button></div>`);
    click("keep", () => overview(current));
    const back = () => afterReceipt(current, batch);
    click("clear", () => {
      if (!left) return removeTest(current, "Teacher PIN needed to clear this test", back);
      if (!saved) return;
      answerPinPrompt(saved.pin, "Teacher PIN needed to clear sent scans", `This removes the ${scanCount(sent)} in that file from this phone.`, async () => {
        try {
          if (await saveTest(rest)) overview(rest, `Cleared the ${scanCount(sent)} sent. ${scanCount(left)} still on this phone to review or send.`);
        } catch (error) { message(saveProblem("The phone could not clear the sent scans", error, "tap Continue again")); }
      }, back);
    });
  }

  function removeTest(test: AnswerTest, title: string, back: () => void) {
    if (!saved) return;
    answerPinPrompt(saved.pin, title, "The test and its scans will be removed from this phone.", clearTest, back);
    async function clearTest() {
      if (!saved) return;
      const tests = { ...saved.tests };
      delete tests[test.session.set];
      try {
        if (await save(Object.keys(tests).length ? { ...saved, tests } : undefined)) await open("Test cleared from this phone.");
      } catch (error) {
        message(saveProblem("The phone could not remove the test", error, "tap Continue again"));
      }
    }
  }

  return { open, accept };
}
