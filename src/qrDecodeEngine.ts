import { readBarcodes } from "zxing-wasm/reader";

export async function readZxingQr(frame: ImageData) {
  const results = await readBarcodes(frame, {
    formats: ["QRCode"], maxNumberOfSymbols: 1, tryHarder: true, tryRotate: true, textMode: "Plain",
  });
  return results[0]?.text || null;
}

export type ReaderName = "Checking camera" | "BarcodeDetector" | "ZXing";
export type DecodeResult = { text: string | null; reader: ReaderName; error?: string };
type NativeDetector = { detect(frame: ImageData): Promise<{ rawValue: string }[]> };
type Detector = {
  new(options: { formats: string[] }): NativeDetector;
  getSupportedFormats(): Promise<string[]>;
};

const nativeWindow = 2000;

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new DOMException("Timed out", "TimeoutError")), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export function errorKind(error: unknown) {
  const name = typeof error === "object" && error && "name" in error ? error.name : undefined;
  return typeof name === "string" && /^[A-Za-z]{1,50}$/.test(name) ? name : "Error";
}

/** One controller per scan. Once native misses the deadline, that scan stays on ZXing. */
export function createQrDecoder(
  Detector: Detector | undefined,
  fallback = readZxingQr,
  now = () => performance.now(),
) {
  let native: NativeDetector | undefined;
  let reader: ReaderName = "Checking camera";
  let lastNativeRead: number | undefined;

  function switchReader(error: string) {
    reader = "ZXing";
    native = undefined;
    return error;
  }

  return async (frame: ImageData, still = false): Promise<DecodeResult> => {
    let error: string | undefined;
    if (reader === "Checking camera") {
      try {
        if (!Detector) error = switchReader("BarcodeDetector is unavailable in the scan worker.");
        else if (!(await within(Detector.getSupportedFormats(), nativeWindow)).includes("qr_code")) {
          error = switchReader("BarcodeDetector does not support QR codes on this device.");
        } else {
          native = new Detector({ formats: ["qr_code"] });
          reader = "BarcodeDetector";
        }
      } catch (cause) {
        error = switchReader(`BarcodeDetector could not start (${errorKind(cause)}).`);
      }
    }
    if (native) {
      const time = now();
      lastNativeRead ??= time;
      const remaining = nativeWindow - (time - lastNativeRead);
      try {
        if (still || remaining > 0) {
          const matches = await within(native.detect(frame), still ? nativeWindow : remaining);
          const text = matches[0]?.rawValue;
          if (text) {
            lastNativeRead = now();
            return { text, reader };
          }
        }
        if (!still && now() - lastNativeRead < nativeWindow) return { text: null, reader };
        error = switchReader(still ? "BarcodeDetector did not find a QR in the photo." : "BarcodeDetector read no QR for 2 seconds.");
      } catch (cause) {
        error = switchReader(`BarcodeDetector failed (${errorKind(cause)}).`);
      }
    }
    try {
      return { text: await fallback(frame), reader, error };
    } catch (cause) {
      return { text: null, reader, error: `ZXing could not decode the frame (${errorKind(cause)}).` };
    }
  };
}
