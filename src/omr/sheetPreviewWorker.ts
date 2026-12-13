import type { SheetConfig } from "./layout";
import type { PrecheckResult } from "./reader";

/** One preview frame in flight. If the check cannot run, leave photo capture available. */
export function openSheetPreviewWorker(expected: SheetConfig) {
  const worker = new Worker(new URL("./sheet-preview.worker.ts", import.meta.url), { type: "module" });
  let pending: ((value: PrecheckResult | undefined) => void) | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function finish(result?: PrecheckResult) {
    clearTimeout(timeout);
    const resolve = pending;
    pending = undefined;
    resolve?.(result);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    worker.terminate();
    finish();
  }

  worker.onmessage = (event: MessageEvent<PrecheckResult>) => finish(event.data);
  worker.onerror = event => {
    event.preventDefault();
    stop();
  };
  worker.onmessageerror = stop;

  function inspect(frame: ImageData) {
    if (stopped || pending) return Promise.resolve(undefined);
    return new Promise<PrecheckResult | undefined>(resolve => {
      pending = resolve;
      timeout = setTimeout(stop, 2_000);
      try {
        worker.postMessage({ frame, expected }, [frame.data.buffer]);
      } catch {
        stop();
      }
    });
  }

  return { inspect, stop };
}
