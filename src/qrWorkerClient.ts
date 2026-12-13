import type { DecodeResult } from "./qrDecodeEngine";

export function openQrWorker() {
  const worker = new Worker(new URL("./qr.worker.ts", import.meta.url), { type: "module" });
  let pending: ((value: DecodeResult) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  function finish(value: DecodeResult) {
    clearTimeout(timer);
    const resolve = pending;
    pending = undefined;
    resolve?.(value);
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    worker.terminate();
    finish({ text: null, reader: "ZXing", error: "The QR reader stopped. Tap Retry camera or reload the page." });
  }
  worker.onmessage = (event: MessageEvent<DecodeResult>) => finish(event.data);
  worker.onerror = event => {
    event.preventDefault();
    finish({ text: null, reader: "ZXing", error: "The QR reader could not start. Reload the page while connected to the internet." });
    stop();
  };
  worker.onmessageerror = () => {
    finish({ text: null, reader: "ZXing", error: "The QR reader could not get the image. Tap Scan from a photo." });
    stop();
  };
  function decode(frame: ImageData, still = false) {
    if (stopped || pending) return Promise.resolve({ text: null, reader: "ZXing", error: "QR worker unavailable." } satisfies DecodeResult);
    return new Promise<DecodeResult>(resolve => {
      pending = resolve;
      timer = setTimeout(() => {
        finish({ text: null, reader: "ZXing", error: "The QR reader stopped responding. Tap Scan from a photo or reload the page." });
        stop();
      }, 8000);
      try {
        worker.postMessage({ frame, still }, [frame.data.buffer]);
      } catch {
        finish({ text: null, reader: "ZXing", error: "The QR reader could not get the image. Tap Scan from a photo." });
        stop();
      }
    });
  }
  return { decode, stop };
}
