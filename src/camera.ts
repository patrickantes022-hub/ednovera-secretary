import { loadPhoto } from "./photo";
import type { ReaderName } from "./qrDecodeEngine";
import { openQrWorker } from "./qrWorkerClient";
import { createSheetStill } from "./sheetStill";

export type QrDiagnostics = { reader: ReaderName; width: number; height: number; fps: number; error: string };
export const emptyDiagnostics = (): QrDiagnostics => ({ reader: "Checking camera", width: 0, height: 0, fps: 0, error: "" });

export async function decodeQrPhoto(file: File) {
  const photo = await loadPhoto(file);
  const canvas = document.createElement("canvas");
  let worker: ReturnType<typeof openQrWorker> | undefined;
  try {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    worker = openQrWorker();
    for (const fraction of [1, 0.7, 0.45]) {
      let frame: ImageData;
      try {
        frame = drawFrame(context, photo.image, photo.width, photo.height, Infinity, fraction);
      } catch {
        // Large stills can exceed the canvas limit. Continue with a smaller crop.
        continue;
      }
      const result = await worker.decode(frame, true);
      if (result.text) return result.text;
    }
    return null;
  } finally {
    worker?.stop();
    photo.release();
    canvas.width = canvas.height = 0;
  }
}

type CameraCapabilities = MediaTrackCapabilities & { focusMode?: string[]; zoom?: { min: number; max: number; step?: number }; torch?: boolean | boolean[] };
type CameraSettings = MediaTrackSettings & { zoom?: number; torch?: boolean };
type CameraOptions = MediaTrackConstraintSet & { focusMode?: string; zoom?: number; torch?: boolean };
export type QrCameraControls = { zoom?: (direction: -1 | 1) => Promise<void>; light?: () => Promise<boolean> };

async function qrCameraControls(track: MediaStreamTrack, constraints: MediaTrackConstraints): Promise<QrCameraControls> {
  const capabilities: CameraCapabilities | undefined = track.getCapabilities?.();
  const settings: CameraSettings = track.getSettings();
  let options: CameraOptions = {};
  async function apply(change: CameraOptions) {
    const next = { ...options, ...change };
    await track.applyConstraints({ ...constraints, advanced: [next] });
    options = next;
  }
  if (capabilities?.focusMode?.includes("continuous")) {
    await apply({ focusMode: "continuous" }).catch(() => undefined);
  }

  const controls: QrCameraControls = {};
  const range = capabilities?.zoom;
  if (range && range.max > range.min) {
    const step = range.step || (range.max - range.min) / 10;
    const steps = Math.max(1, Math.round((range.max - range.min) / (step * 10)));
    controls.zoom = async direction => {
      const current = (track.getSettings() as CameraSettings).zoom ?? options.zoom ?? settings.zoom ?? range.min;
      const zoom = Math.min(range.max, Math.max(range.min, current + direction * steps * step));
      if (zoom !== current) await apply({ zoom });
    };
  }
  if (capabilities?.torch === true || (Array.isArray(capabilities?.torch) && capabilities.torch.includes(true))) {
    controls.light = async () => {
      const torch = !(options.torch ?? settings.torch ?? false);
      await apply({ torch });
      return torch;
    };
  }
  return controls;
}

// Read pixels from the centre of the native video raster, without CSS transforms or resampling.
export function startCamera(
  video: HTMLVideoElement, read: (text: string) => void, failure: () => void, controls: (value: QrCameraControls) => void,
  report: (stats: QrDiagnostics) => void,
) {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const stats = emptyDiagnostics();
  let worker: ReturnType<typeof openQrWorker> | undefined;
  let lastVideoTime = -1;
  let firstFrame: number | undefined;
  const attempts: number[] = [];

  const camera = startVideo(video, async () => {
    if (video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;
    stats.width = video.videoWidth;
    stats.height = video.videoHeight;
    if (!context) {
      stats.error = "The camera image could not be read. Tap Scan from a photo.";
      report(stats);
      return;
    }
    try {
      worker ??= openQrWorker();
      const frame = drawFrame(context, video, stats.width, stats.height, Infinity, 0.72, true);
      const started = performance.now();
      firstFrame ??= started;
      const result = await worker.decode(frame);
      if (!video.srcObject) return;
      const finished = performance.now();
      attempts.push(finished);
      while (attempts[0] < finished - 2000) attempts.shift();
      stats.fps = Math.round(attempts.length * 1000 / Math.max(1000, Math.min(2000, finished - firstFrame)));
      stats.reader = result.reader;
      if (result.error) stats.error = result.error;
      report(stats);
      if (result.text) read(result.text);
    } catch {
      stats.error = "The QR reader could not get the camera image. Tap Scan from a photo.";
      report(stats);
    }
  }, () => {
    stats.error ||= "The camera is unavailable or stopped. Tap Retry camera or Scan from a photo.";
    stats.fps = 0;
    report(stats);
    failure();
  }, false, controls);

  return () => {
    camera();
    worker?.stop();
    canvas.width = canvas.height = 0;
  };
}

export const sheetPreviewSize = 800;

export function startCameraFrames(
  video: HTMLVideoElement, preview: (frame: ImageData, capturedAt: number) => Promise<void>,
  failure: () => void, checking: () => boolean, controls?: (value: QrCameraControls) => void,
) {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  let lastVideoTime = -1;
  const takeStill = createSheetStill(() => (video.srcObject as MediaStream | null)?.getVideoTracks()[0]);

  function capture(limit = Infinity) {
    if (!context || !video.srcObject || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) return;
    return drawFrame(context, video, video.videoWidth, video.videoHeight, limit);
  }

  const stopVideo = startVideo(video, async () => {
    if (!checking() || video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;
    const capturedAt = performance.now();
    const frame = capture(sheetPreviewSize);
    if (frame) await preview(frame, capturedAt);
  }, failure, true, controls);

  async function capturePair() {
    const first = await freshFrame();
    if (!first) return;
    const firstReadback = performance.now();
    const second = await freshFrame();
    if (second?.width === first.width && second.height === first.height) {
      performance.measure("sheet-frame-gap", { start: firstReadback, end: performance.now() });
      return [first, second] as const;
    }
  }

  function freshFrame(): Promise<ImageData | undefined> {
    if (!video.srcObject) return Promise.resolve(undefined);
    if (typeof video.requestVideoFrameCallback === "function") {
      return new Promise(resolve => {
        const callback = video.requestVideoFrameCallback(() => {
          clearTimeout(timeout);
          resolve(capture(2200));
        });
        const timeout = setTimeout(() => {
          video.cancelVideoFrameCallback(callback);
          resolve(undefined);
        }, 245);
      });
    }
    const time = video.currentTime;
    return new Promise(resolve => {
      const timeout = setTimeout(() => { cancelAnimationFrame(callback); resolve(undefined); }, 245);
      let callback = requestAnimationFrame(poll);
      function poll() {
        if (video.srcObject && video.currentTime === time) { callback = requestAnimationFrame(poll); return; }
        clearTimeout(timeout);
        resolve(capture(2200));
      }
    });
  }
  return {
    capture,
    capturePair,
    takeStill,
    stop() {
      stopVideo();
      canvas.width = canvas.height = 0;
    },
  };
}

function startVideo(
  video: HTMLVideoElement, scanFrame: () => Promise<void> | void, failure: () => void, fullResolution: boolean,
  controls?: (value: QrCameraControls) => void,
) {
  let stopped = false;
  let stream: MediaStream | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const constraints: MediaTrackConstraints = {
    facingMode: { ideal: "environment" },
    width: { ideal: fullResolution ? 4096 : controls ? 1920 : 1280 },
    height: { ideal: fullResolution ? 4096 : controls ? 1080 : 720 },
  };

  function stop() {
    stopped = true;
    clearTimeout(timer);
    stream?.getTracks().forEach(track => track.stop());
    if (stream && video.srcObject === stream) video.srcObject = null;
  }

  function fail() {
    if (stopped) return;
    stop();
    failure();
  }

  async function scan() {
    if (stopped) return;
    try {
      const started = performance.now();
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth && video.videoHeight) await scanFrame();
      const interval = fullResolution ? 150 : controls ? 150 : 180;
      if (!stopped) timer = setTimeout(scan, Math.max(0, interval - (performance.now() - started)));
    } catch {
      fail();
    }
  }

  void (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: constraints });
      if (stopped) return stop();
      for (const track of stream.getVideoTracks()) {
        track.addEventListener("ended", fail);
        if (fullResolution) {
          const capabilities = track.getCapabilities?.();
          if (capabilities?.width?.max && capabilities.height?.max) {
            // The maxima may belong to different stream modes. The browser chooses the closest supported pair.
            await track.applyConstraints({ width: { ideal: capabilities.width.max }, height: { ideal: capabilities.height.max } })
              .catch(() => undefined);
          }
        }
        if (controls) {
          const active = fullResolution ? { ...constraints, width: { ideal: track.getSettings().width },
            height: { ideal: track.getSettings().height } } : constraints;
          const value = await qrCameraControls(track, active);
          if (!stopped) controls(value);
        }
        if (stopped) return stop();
      }
      video.srcObject = stream;
      await video.play();
      await scan();
    } catch {
      fail();
    }
  })();

  return stop;
}

export function drawFrame(
  context: CanvasRenderingContext2D, source: CanvasImageSource, width: number, height: number, limit: number, fraction = 1, square = false,
) {
  const sourceWidth = Math.max(1, Math.round((square ? Math.min(width, height) : width) * fraction));
  const sourceHeight = Math.max(1, Math.round((square ? Math.min(width, height) : height) * fraction));
  const scale = Math.min(1, limit / Math.max(sourceWidth, sourceHeight));
  const w = Math.max(1, Math.round(sourceWidth * scale));
  const h = Math.max(1, Math.round(sourceHeight * scale));
  const { canvas } = context;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  context.drawImage(source, Math.floor((width - sourceWidth) / 2), Math.floor((height - sourceHeight) / 2),
    sourceWidth, sourceHeight, 0, 0, w, h);
  return context.getImageData(0, 0, w, h);
}
