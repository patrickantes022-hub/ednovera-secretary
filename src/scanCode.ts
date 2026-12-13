import { decodeQrPhoto, emptyDiagnostics, startCamera, type QrCameraControls, type QrDiagnostics } from "./camera";
import { AnswerSessionScanner, RequestScanner, SetupScanner, type AnswerSession, type ScoresRequest, type Setup } from "./format";
import { createStallTimer, isNewerEnvelope, newCodeMessage, newerEnvelope, stalledMessage, waitingMessage } from "./scanProgress";
import { wrongClass } from "./scores";
import { app, click, errorSlot, message, setCamera, show, stopCamera } from "./view";

type ScanRoutes = {
  back: () => void;
  classLink: () => string | undefined;
  setup: (setup: Setup) => void | Promise<void>;
  scores: (request: ScoresRequest) => void | Promise<void>;
  answers: (session: AnswerSession) => void | Promise<void>;
};

const names = { EDNSET: "Class list", EDNANS: "Answer-sheet test", EDNSCR: "Test scores" } as const;
const notEdnovera = "This isn't an Ednovera code. Scan the code on your teacher's Ednovera screen.";
const differentKind = "That’s a different kind of Ednovera code. Finish scanning this code first, or tap Start over.";

export function openCodeScanner(routes: ScanRoutes) {
  show(`<section class="qr-scan">
    <h1>Scan code</h1>
    <p class="scan-guide">Point at the code on the teacher's screen. Keep still.</p>
    <div class="qr-camera"><video autoplay muted playsinline aria-label="Camera preview"></video>
      <div class="qr-frame" aria-hidden="true"></div>
    </div>
    <div id="qr-complete-mark" class="scan-complete-mark" aria-hidden="true" hidden>✓</div>
    <div class="scan-progress">
      <p id="progress" role="status">Looking for an Ednovera code…</p>
      <progress id="qr-progress-bar" aria-label="QR collection progress" max="1" value="0"></progress>
    </div>
    <p id="scan-feedback" class="scan-feedback" role="status" hidden></p>${errorSlot}
    <div class="scan-secondary">
      <div class="actions scan-camera-controls" role="group" aria-label="Camera controls">
        <button id="qr-zoom-in" hidden>Zoom +</button><button id="qr-zoom-out" hidden>Zoom −</button>
        <button id="qr-light" aria-pressed="false" hidden>Light</button>
      </div>
      <div class="actions scan-actions">
        <button id="qr-photo">Scan from a photo</button>
        <input id="qr-photo-file" type="file" accept="image/*" capture="environment" hidden>
        <button id="start-over" hidden>Start over</button>
        <button id="retry-camera" hidden>Retry camera</button><button id="cancel">Cancel</button>
      </div>
      <details class="qr-diagnostics"><summary>Having trouble?</summary>
        <dl><dt>Reader</dt><dd id="qr-reader"></dd><dt>Camera resolution</dt><dd id="qr-resolution"></dd>
        <dt>Frames decoded per second</dt><dd id="qr-rate"></dd><dt>Last error</dt><dd id="qr-error"></dd></dl>
      </details>
    </div>
    </section>`);
  const scanners = { EDNSET: new SetupScanner(), EDNSCR: new RequestScanner(), EDNANS: new AnswerSessionScanner() };
  let active: keyof typeof scanners | undefined;
  let scanningPhoto = false;
  let completing = false;
  let blocked = false;
  let cameraControls: QrCameraControls = {};
  const screen = app.querySelector<HTMLElement>(".qr-scan")!;
  const video = screen.querySelector("video")!;
  const cancel = screen.querySelector<HTMLButtonElement>("#cancel")!;
  const retry = screen.querySelector<HTMLButtonElement>("#retry-camera")!;
  const restart = screen.querySelector<HTMLButtonElement>("#start-over")!;
  const progress = screen.querySelector<HTMLElement>("#progress")!;
  const progressBar = screen.querySelector<HTMLProgressElement>("#qr-progress-bar")!;
  const feedback = screen.querySelector<HTMLElement>("#scan-feedback")!;
  const mark = screen.querySelector<HTMLElement>("#qr-complete-mark")!;
  const diagnostic = screen.querySelector<HTMLElement>(".qr-diagnostics")!;
  const photo = screen.querySelector<HTMLButtonElement>("#qr-photo")!;
  const picker = screen.querySelector<HTMLInputElement>("#qr-photo-file")!;
  const zoomIn = screen.querySelector<HTMLButtonElement>("#qr-zoom-in")!;
  const zoomOut = screen.querySelector<HTMLButtonElement>("#qr-zoom-out")!;
  const light = screen.querySelector<HTMLButtonElement>("#qr-light")!;

  function updateControls(value: QrCameraControls) {
    cameraControls = value;
    zoomIn.hidden = zoomOut.hidden = !value.zoom;
    light.hidden = !value.light;
    light.setAttribute("aria-pressed", "false");
  }

  async function adjustCamera(action: () => Promise<unknown>) {
    zoomIn.disabled = zoomOut.disabled = light.disabled = true;
    try {
      await action();
    } catch {
      if (screen.isConnected) message("The camera could not change that setting. Move the phone to adjust the view or tap Scan from a photo.");
    } finally {
      zoomIn.disabled = zoomOut.disabled = light.disabled = false;
    }
  }

  function tell(text: string) {
    if (feedback.textContent !== text) feedback.textContent = text;
    feedback.hidden = !text;
  }

  const stall = createStallTimer(() => {
    if (screen.isConnected && active && !completing && !blocked) tell(stalledMessage(scanners[active].missingParts));
  });

  function failure(text: string, reset = false) {
    if (!screen.isConnected) return;
    stall.stop();
    stopCamera();
    updateControls({});
    message(text);
    delete screen.dataset.complete;
    mark.hidden = true;
    completing = false;
    blocked = reset;
    cancel.disabled = false;
    photo.disabled = reset || scanningPhoto;
    retry.hidden = reset;
    if (reset) {
      restart.hidden = false;
      progress.textContent = "Start over when you’re ready.";
      progressBar.value = 0;
    }
  }

  function showDiagnostics(stats: QrDiagnostics) {
    diagnostic.querySelector("#qr-reader")!.textContent = stats.reader;
    diagnostic.querySelector("#qr-resolution")!.textContent =
      stats.width ? `${stats.width} × ${stats.height}` : "Waiting for video";
    diagnostic.querySelector("#qr-rate")!.textContent = String(stats.fps);
    // A native-reader fallback has already recovered. Give an action if the new reader still cannot find the code.
    const recovery = stats.error.startsWith("BarcodeDetector")
      ? " If the QR still won’t scan, tap Scan from a photo."
      : stats.error.startsWith("ZXing") ? " Tap Scan from a photo or reload this page." : "";
    diagnostic.querySelector("#qr-error")!.textContent = stats.error ? stats.error + recovery : "None";
  }

  async function read(text: string) {
    if (completing || blocked || !screen.isConnected) return;
    const kind = /^(EDNSET|EDNANS|EDNSCR)[12]\./.exec(text)?.[1] as keyof typeof scanners | undefined;
    if (!kind) return tell(isNewerEnvelope(text) ? newerEnvelope : notEdnovera);
    if (active && kind !== active) return tell(differentKind);
    try {
      // The existing reader validates the envelope and keeps different sets, cuts and duplicate parts separate.
      const result = scanners[kind].read(text);
      if (!result) {
        if (!active) tell("This Ednovera code could not be read. Ask your teacher to show the code again on their Ednovera screen.");
        return;
      }
      active = kind;
      restart.hidden = false;
      tell(result.restarted ? newCodeMessage : "");
      message("");
      const label = names[kind];
      progress.textContent = `${label} found — keep still. ${result.json === undefined
        ? waitingMessage(result.count, result.total, scanners[kind].missingParts) : `Got ${result.count} of ${result.total}.`}`;
      progressBar.max = result.total;
      progressBar.value = result.count;
      if (result.json === undefined) return stall.progress();
      stall.stop();
      const classLink = routes.classLink();
      if (classLink && "request" in result && result.request && result.request.linkId !== classLink) return failure(wrongClass, true);

      completing = true;
      stopCamera();
      cancel.disabled = photo.disabled = true;
      screen.dataset.complete = "true";
      mark.hidden = false;
      progress.textContent = `${label} scanned`;
      navigator.vibrate?.(80);
      await new Promise<void>(resolve => setTimeout(resolve, 300));
      if (!screen.isConnected) return;
      if ("session" in result && result.session) await routes.answers(result.session);
      else if ("request" in result && result.request) await routes.scores(result.request);
      else if ("setup" in result && result.setup) await routes.setup(result.setup);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      failure(detail === wrongClass ? wrongClass
        : detail.startsWith("Update the app") ? detail
        : completing ? "The code was read, but the phone could not save it. Tap Start over to scan it again."
        : "The phone could not read this code. Tap Start over and scan the code from Ednovera again.", true);
    }
  }

  function openCamera() {
    retry.hidden = true;
    message("");
    showDiagnostics(emptyDiagnostics());
    setCamera(startCamera(video, text => { if (!scanningPhoto) void read(text); },
      () => failure("The camera could not open. Allow camera access and tap Retry camera, or tap Scan from a photo."), updateControls, showDiagnostics));
  }

  zoomIn.onclick = () => void adjustCamera(async () => { await cameraControls.zoom?.(1); });
  zoomOut.onclick = () => void adjustCamera(async () => { await cameraControls.zoom?.(-1); });
  light.onclick = () => void adjustCamera(async () => {
    const on = await cameraControls.light?.();
    light.setAttribute("aria-pressed", String(on === true));
  });
  click("qr-photo", () => picker.click());
  picker.onchange = async () => {
    const file = picker.files?.[0];
    picker.value = "";
    if (!file || completing || blocked || scanningPhoto) return;
    scanningPhoto = photo.disabled = true;
    message("");
    try {
      const text = await decodeQrPhoto(file);
      if (!screen.isConnected) return;
      if (text) await read(text);
      else message("No readable QR was found in this photo. Tap Scan from a photo and choose a picture with one whole QR.");
    } catch {
      if (screen.isConnected) message("This photo could not be opened. Tap Scan from a photo and choose a JPG or PNG.");
    } finally {
      scanningPhoto = false;
      if (!blocked && !completing) photo.disabled = false;
    }
  };
  restart.onclick = () => { stall.stop(); openCodeScanner(routes); };
  retry.onclick = openCamera;
  cancel.onclick = () => { stall.stop(); routes.back(); };
  openCamera();
}
