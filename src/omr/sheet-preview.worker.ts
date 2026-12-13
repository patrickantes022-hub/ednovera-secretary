import type { SheetConfig } from "./layout";
import { precheck } from "./reader";

self.addEventListener("message", (event: MessageEvent<{ frame: ImageData; expected: SheetConfig }>) => {
  const { frame, expected } = event.data;
  self.postMessage(precheck(frame, expected, 800, true));
});
