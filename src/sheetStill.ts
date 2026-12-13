type PhotoSize = { imageWidth?: number; imageHeight?: number };
type PhotoCapabilities = { imageWidth?: { max: number }; imageHeight?: { max: number } };
type StillCamera = {
  getPhotoCapabilities?(): Promise<PhotoCapabilities>;
  takePhoto(size?: PhotoSize): Promise<Blob>;
};
type ImageCaptureConstructor = new (track: MediaStreamTrack) => StillCamera;
export type StillResult = { photos: readonly [Blob, Blob?] } | { fallback: "unavailable" | "failed" };

async function withDeadline<T>(action: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([action, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The camera stopped responding.")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function maximumPhotoSize(camera: StillCamera): Promise<PhotoSize | undefined> {
  if (!camera.getPhotoCapabilities) return;
  try {
    const capabilities = await withDeadline(camera.getPhotoCapabilities(), 300);
    const imageWidth = capabilities.imageWidth?.max ?? 0;
    const imageHeight = capabilities.imageHeight?.max ?? 0;
    if (imageWidth > 0 && imageHeight > 0 && Number.isFinite(imageWidth) && Number.isFinite(imageHeight)) {
      return { imageWidth, imageHeight };
    }
  } catch { /* The browser picks its still size when capabilities cannot be read. */ }
}

/** Camera hardware can only take one still at a time. Discard a partial pair if the second still fails. */
export function createSheetStill(getTrack: () => MediaStreamTrack | undefined) {
  let track: MediaStreamTrack | undefined;
  let camera: StillCamera | undefined;
  let size: PhotoSize | undefined;
  return async (pair: boolean): Promise<StillResult> => {
    const ImageCapture = (globalThis as { ImageCapture?: ImageCaptureConstructor }).ImageCapture;
    const currentTrack = getTrack();
    if (!ImageCapture || !currentTrack) return { fallback: "unavailable" };
    try {
      if (track !== currentTrack || !camera) {
        camera = new ImageCapture(currentTrack);
        track = currentTrack;
        if (typeof camera.takePhoto !== "function") return { fallback: "unavailable" };
        size = await maximumPhotoSize(camera);
      }
      if (typeof camera.takePhoto !== "function") return { fallback: "unavailable" };
      if (getTrack() !== currentTrack || currentTrack.readyState === "ended") return { fallback: "failed" };
      const first = await withDeadline(camera.takePhoto(size), 2500);
      if (!first.size || getTrack() !== currentTrack) return { fallback: "failed" };
      if (!pair) return { photos: [first] };
      const second = await withDeadline(camera.takePhoto(size), 2500);
      return second.size && getTrack() === currentTrack ? { photos: [first, second] } : { fallback: "failed" };
    } catch { return { fallback: "failed" }; }
  };
}
