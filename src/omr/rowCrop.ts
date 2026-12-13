import { applyH, solveHomography, type Pt } from "./geometry";
import type { OriginalPhotoPixels, Raster } from "./raster";

export async function rowCrop(frame: Raster | OriginalPhotoPixels, corners: Pt[]): Promise<Blob | undefined> {
  const width = 220, height = 48;
  const map = solveHomography([[0, 0], [width, 0], [width, height], [0, height]], corners);
  if (!map) return;
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  const context = canvas.getContext("2d");
  if (!context) return;
  const image = context.createImageData(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [u, v] = applyH(map, x + 0.5, y + 0.5);
      const dest = (y * width + x) * 4;
      if (u < 0 || v < 0 || u >= frame.width || v >= frame.height) {
        image.data.fill(255, dest, dest + 4);
        continue;
      }
      const col = Math.floor(u), row = Math.floor(v);
      if ("data" in frame) {
        const src = 4 * (row * frame.width + col);
        image.data.set(frame.data.subarray(src, src + 4), dest);
      } else frame.copyPixel(col, row, image.data, dest);
    }
  }
  context.putImageData(image, 0, 0);
  return new Promise(resolve => canvas.toBlob(blob => resolve(blob ?? undefined), "image/jpeg", 0.73));
}
