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
  let checking: Promise<void> | undefined;
  let nextCheck: number;

  const canReload = () => app.dataset.updateSafe === "true";

  function render() {
    banner.hidden = !(controller && registration.waiting) && !activatedElsewhere && !applying;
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
        .catch(() => { /* Retry at the next foreground or hourly check. */ })
        .then(() => {
          // update() can finish before the new worker has precached its files.
          const worker = registration.installing;
          if (!worker) return;
          return new Promise<void>(resolve => {
            const finished = () => {
              if (worker.state === "installing" || worker.state === "parsed") return;
              worker.removeEventListener("statechange", finished);
              resolve();
            };
            worker.addEventListener("statechange", finished);
            finished();
          });
        })
        .finally(() => {
          checking = undefined;
          render();
        });
    }
    return checking;
  }

  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible") return;
    const screen = app.firstElementChild;
    const wasSafe = canReload();
    await check();
    if (wasSafe && app.firstElementChild === screen) applyAutomatically();
  });

  function scheduleCheck() {
    window.clearTimeout(nextCheck);
    nextCheck = window.setTimeout(() => {
      if (document.visibilityState === "visible") void check();
    }, hour);
  }

  function applyAutomatically() {
    if (document.visibilityState === "visible") applyUpdate(true);
  }

  scheduleCheck();
  new MutationObserver(render).observe(app, { attributes: true, attributeFilter: ["data-update-safe"] });
  render();
  return applyAutomatically;
}
