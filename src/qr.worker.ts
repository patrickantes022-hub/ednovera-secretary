import { prepareZXingModule } from "zxing-wasm/reader";
import wasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";
import { createQrDecoder } from "./qrDecodeEngine";

prepareZXingModule({ overrides: { locateFile: () => wasmUrl } });

const detector = (globalThis as { BarcodeDetector?: Parameters<typeof createQrDecoder>[0] }).BarcodeDetector;
const decode = createQrDecoder(detector);

self.addEventListener("message", async (event: MessageEvent<{ frame: ImageData; still: boolean }>) => {
  self.postMessage(await decode(event.data.frame, event.data.still));
});
