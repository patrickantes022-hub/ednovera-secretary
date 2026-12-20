import { app } from "./view";

const hour = 60 * 60 * 1000;
const updatedAutomatically = "ednovera-secretary:auto-updated";

export function showPhoneUpdateNote() {
  try {
    if (sessionStorage.getItem(updatedAutomatically) !== "true") return;
    sessionStorage.removeItem(updatedAutomatically);
  } catch {
    return;
  }

  const note = document.createElement("p");
  note.className = "banner";
  note.setAttribute("role", "status");
  note.textContent = "Updated to version " + import.meta.env.PHONE_VERSION + ".";
  app.querySelector("h1")?.after(note);
}

export function watchForPhoneUpdate(registration: ServiceWorkerRegistration) {
  const workers = navigator.serviceWorker;
  const banner = document.querySelector<HTMLElement>("#phone-update")!;
  const hint = document.querySelector<HTMLElement>("#phone-update-hint")!;
  const button = document.querySelector<HTMLButtonElement>("#phone-update-button")!;
  let controller = workers.controller;
  let activatedElsewhere = false;
  let applying: ServiceWorker | undefined;
  let automatic = false;
  let reloading = false;
  let checking: Promise<boolean> | undefined;
  let manualChecking = false;
  let manualRequested = false;
  let manualResult = "";
  let nextCheck: number;

  const canReload = () => app.dataset.updateSafe === "true";

  const updateReady = () => Boolean(controller && registration.waiting) || activatedElsewhere;

  function render() {
    banner.hidden = !updateReady() && !applying;
    const checkButton = app.querySelector<HTMLButtonElement>("#phone-check-update");
    const result = app.querySelector("#phone-check-result");
    if (checkButton) checkButton.disabled = manualChecking || Boolean(applying);
    if (result) result.textContent = manualChecking ? "Checking." : updateReady() ? "" : manualResult;
    button.disabled = !canReload() || Boolean(applying);
    hint.textContent = applying ? "Updating…" : canReload() ? "" : "An Ednovera task is open. Finish or go back before tapping Update now.";
  }

  function reloadOnce() {
    if (reloading) return;
    reloading = true;
    if (automatic) {
      try { sessionStorage.setItem(updatedAutomatically, "true"); }
      catch { /* The update still works when session storage is unavailable. */ }
    }
    window.location.reload();
  }

  function watch(worker: ServiceWorker | null) {
    worker?.addEventListener("statechange", () => {
      if (applying === worker && worker.state === "redundant" && !reloading) {
        applying = undefined;
        app.inert = false;
      }
      render();
    });
  }

  workers.addEventListener("controllerchange", () => {
    // The first installation can also claim this page without an update in progress.
    if (controller && workers.controller && controller !== workers.controller) activatedElsewhere = true;
    controller = workers.controller;
    if (applying) reloadOnce();
    else render();
  });
  registration.addEventListener("updatefound", () => watch(registration.installing));
  watch(registration.installing);
  watch(registration.waiting);

  function applyUpdate(isAutomatic: boolean) {
    if (!canReload() || applying || reloading) return;
    if (!isAutomatic && activatedElsewhere) {
      automatic = false;
      return reloadOnce();
    }
    const waiting = registration.waiting;
    if (!controller || !waiting) return;
    applying = waiting;
    automatic = isAutomatic;
    // Keep the saved screen from opening a new editor before the worker takes over.
    app.inert = true;
    render();
    waiting.postMessage({ type: "SKIP_WAITING" });
  }

  button.addEventListener("click", () => applyUpdate(false));

  function check() {
    if (!checking) {
      scheduleCheck();
      checking = registration.update()
        .then(async () => {
          // update() can finish before the new worker has precached its files.
          const worker = registration.installing;
          if (!worker) return true;
          await new Promise<void>(resolve => {
            const finished = () => {
              if (worker.state === "installing" || worker.state === "parsed") return;
              worker.removeEventListener("statechange", finished);
              resolve();
            };
            worker.addEventListener("statechange", finished);
            finished();
          });
          return worker.state !== "redundant";
        })
        .catch(() => false)
        .finally(() => {
          checking = undefined;
          render();
        });
    }
    return checking;
  }

  async function checkManually() {
    if (manualChecking || applying || reloading) return;
    if (updateReady()) return render();
    if (!navigator.onLine) {
      manualResult = "Couldn't check: offline";
      return render();
    }
    manualRequested = true;
    manualChecking = true;
    render();
    const ok = await check();
    manualChecking = false;
    manualResult = ok ? "You have the latest version"
      : navigator.onLine ? "Couldn't check for updates." : "Couldn't check: offline";
    render();
  }

  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible") return;
    const screen = app.firstElementChild;
    const wasSafe = canReload();
    await check();
    if (!manualChecking && wasSafe && app.firstElementChild === screen) applyAutomatically();
  });

  function scheduleCheck() {
    window.clearTimeout(nextCheck);
    nextCheck = window.setTimeout(() => {
      if (document.visibilityState === "visible") void check();
    }, hour);
  }

  function applyAutomatically() {
    render();
    if (!manualRequested && document.visibilityState === "visible") applyUpdate(true);
  }

  scheduleCheck();
  new MutationObserver(render).observe(app, { attributes: true, attributeFilter: ["data-update-safe"] });
  render();
  return { applyAutomatically, checkManually };
}
