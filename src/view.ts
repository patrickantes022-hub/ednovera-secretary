import { matchesPin, saveProblem, type Pin } from "./storage";

export const app = document.querySelector<HTMLElement>("#app")!;
export const escape = (text: string) => text.replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
export const pinField = (label: string, name: string) =>
  `<label>${label}<input name="${name}" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" required autocomplete="off"></label>`;
let cameraCleanup: (() => void) | undefined;

let blocker: HTMLElement | undefined;

export function setCamera(stop: () => void) {
  // A camera opened behind a blocking message is closed again at once.
  if (blocker) return stop();
  cameraCleanup = stop;
}

export function stopCamera() {
  cameraCleanup?.();
  cameraCleanup = undefined;
}

/** Replaces the app with one message and one button. Nothing behind it can be used until `unblockApp`. */
export function blockApp(title: string, text: string, label?: string, action?: () => void | Promise<void>) {
  stopCamera();
  app.hidden = true;
  app.dataset.updateSafe = "false";
  blocker?.remove();
  const panel = document.createElement("section");
  panel.className = "blocked";
  panel.setAttribute("role", "alert");
  panel.innerHTML = `<h1>${escape(title)}</h1><p>${escape(text)}</p>${label ? `<div class="stack"><button class="primary">${escape(label)}</button></div>` : ""}`;
  app.before(panel);
  blocker = panel;
  const button = panel.querySelector("button");
  if (button) button.onclick = async () => {
    button.disabled = true;
    try { await action?.(); }
    finally { button.disabled = false; }
  };
}

export function unblockApp() {
  blocker?.remove();
  blocker = undefined;
  app.hidden = false;
}

export function show(html: string, { updateSafe = false } = {}) {
  // Editing and review screens opt out by default, including screens added later.
  app.dataset.updateSafe = String(updateSafe);
  stopCamera();
  app.innerHTML = html;
  app.removeAttribute("aria-busy");
  window.scrollTo(0, 0);
  const heading = app.querySelector<HTMLElement>("h1");
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
}

export function click(id: string, action: (event: MouseEvent) => void) {
  app.querySelector<HTMLElement>("#" + id)?.addEventListener("click", action);
}

export const scanCodeButton = (kind: "class" | "test", primary = true) =>
  `<button type="button" id="scan-code" class="scan-code-button ${primary ? "primary" : ""}"><span class="scan-icon" aria-hidden="true"></span>Scan ${kind} code</button>`;

export function scanIllustration(instructions: string) {
  return `<figure class="scan-explainer">
    <div class="scan-illustration" aria-hidden="true">
      <span class="draw-laptop"><i class="draw-qr"></i></span>
      <span class="draw-arrow"></span>
      <span class="draw-phone"><i class="draw-qr"></i></span>
    </div>
    <figcaption>${instructions}</figcaption>
  </figure>`;
}

export function statusBanner(text: string) {
  return text ? `<p class="banner" role="status">${escape(text)}</p>` : "";
}

export function message(text: string) {
  const node = app.querySelector<HTMLElement>("#message");
  if (node) {
    node.textContent = text;
    node.hidden = !text;
  }
}

export const errorSlot = '<p id="message" class="notice" role="alert" hidden></p>';

export function handleSubmit(action: (values: FormData) => Promise<void>) {
  const form = app.querySelector("form")!;
  const button = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (button.disabled) return;
    const cancel = form.querySelector<HTMLButtonElement>('#cancel');
    button.disabled = true;
    if (cancel) cancel.disabled = true;
    try {
      await action(new FormData(form));
    } catch (error) {
      message(saveProblem("The phone could not save the change", error, "tap the button again"));
    } finally {
      button.disabled = false;
      if (cancel) cancel.disabled = false;
    }
  });
}

export function promptPin(expected: Pin, title: string, description: string, verified: () => void | Promise<void>, cancel: () => void) {
  show(`<h1>${title}</h1><p>${description}</p><form class="stack">
    ${pinField("Teacher PIN", "pin")}${errorSlot}<button type="submit" class="primary">Continue</button>
    <button type="button" id="cancel">Cancel</button></form>`);
  click("cancel", cancel);
  handleSubmit(async values => {
    const entered = String(values.get("pin"));
    if (!/^\d{4}$/.test(entered) || !(await matchesPin(entered, expected))) return message("That PIN does not match. Ask your teacher to enter the correct 4-digit PIN.");
    if (app.contains(formMarker)) await verified();
  });
  const formMarker = app.querySelector("form")!;
}
