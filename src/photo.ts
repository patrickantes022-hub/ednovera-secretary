import { sheetReadSize, type OriginalPhotoPixels, type Raster } from "./omr/raster";

export async function loadPhoto(file: Blob) {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { image: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch {
      // The image element can decode some formats the bitmap API does not support.
    }
  }
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.src = url;
  const release = () => URL.revokeObjectURL(url);
  try {
    await image.decode();
    return { image, width: image.naturalWidth, height: image.naturalHeight, release };
  } catch (error) {
    release();
    throw error;
  }
}

export type SheetRaster = { frame: Raster; original?: OriginalPhotoPixels };

/** Use a reduced copy for registration only when the original won't fit safely into a single canvas. */
export async function readPhotoRaster(file: Blob): Promise<SheetRaster & { release(): void }> {
  const photo = await loadPhoto(file);
  const canvas = document.createElement("canvas");
  let keepOriginal = false;
  try {
    if (!photo.width || !photo.height) throw new Error("The photo has no pixels.");
    const longestSide = Math.max(photo.width, photo.height);
    const tiled = longestSide > 4096 || photo.width * photo.height > 12_500_000;
    const scale = tiled ? sheetReadSize / longestSide : 1;
    canvas.width = Math.round(photo.width * scale);
    canvas.height = Math.round(photo.height * scale);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("The browser could not open a canvas at the photo's size.");
    context.drawImage(photo.image, 0, 0, canvas.width, canvas.height);
    const frame = context.getImageData(0, 0, canvas.width, canvas.height);
    if (!frame.data.some((value, index) => index % 4 === 3 && value > 0)) throw new Error("The browser could not read the photo pixels.");
    if (!tiled) return { frame, release() {} };
    const native = openTiles(photo.image, photo.width, photo.height);
    keepOriginal = true;
    return { frame, original: native, release() { native.close(); photo.release(); } };
  } finally {
    if (!keepOriginal) photo.release();
    canvas.width = canvas.height = 0;
  }
}

function openTiles(image: CanvasImageSource, width: number, height: number) {
  const side = 256;
  const columns = Math.ceil(width / side);
  const canvas = Object.assign(document.createElement("canvas"), { width: side, height: side });
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("The browser could not sample the original photo.");
  const tiles = new Map<number, ImageData>();
  function tile(col: number, row: number) {
    const x = Math.floor(col / side), y = Math.floor(row / side);
    const key = y * columns + x;
    const kept = tiles.get(key);
    if (kept) return kept.data;
    const w = Math.min(side, width - x * side), h = Math.min(side, height - y * side);
    context!.clearRect(0, 0, side, side);
    context!.drawImage(image, x * side, y * side, w, h, 0, 0, w, h);
    const pixels = context!.getImageData(0, 0, side, side);
    if (tiles.size === 16) tiles.delete(tiles.keys().next().value!);
    tiles.set(key, pixels);
    return pixels.data;
  }
  const offset = (col: number, row: number) => 4 * ((row % side) * side + col % side);
  return {
    width, height,
    darkestChannel(col: number, row: number) {
      const data = tile(col, row), i = offset(col, row);
      return Math.min(data[i], data[i + 1], data[i + 2]);
    },
    copyPixel(col: number, row: number, target: Uint8ClampedArray, dest: number) {
      const data = tile(col, row), i = offset(col, row);
      target.set(data.subarray(i, i + 4), dest);
    },
    close() { tiles.clear(); canvas.width = canvas.height = 0; },
  };
}
