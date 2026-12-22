import QRCode from "qrcode";

function fixtureQr(text: string) {
  return QRCode.create([{ data: Buffer.from(text, "ascii"), mode: "byte" }], { errorCorrectionLevel: "M" }).modules;
}

export function qrModuleCount(text: string) {
  return fixtureQr(text).size;
}

type Pixels = { data: Uint8ClampedArray; width: number; height: number };

export function screenPhoto(text: string, pitch: number, { width = 1280, height = 720, offsetX = 0, blur = 0.6 } = {}): Pixels {
  const qr = fixtureQr(text);
  const margin = 4;
  const size = qr.size + 2 * margin;
  const modules = new Uint8Array(size * size);
  for (let row = 0; row < qr.size; row++) {
    for (let col = 0; col < qr.size; col++) {
      if (qr.get(row, col)) modules[(row + margin) * size + col + margin] = 1;
    }
  }
  const left = (width - size * pitch) / 2 + offsetX + 0.27;
  const top = (height - size * pitch) / 2 + 0.61;
  function blackAt(x: number, y: number) {
    const col = Math.floor((x - left) / pitch), row = Math.floor((y - top) / pitch);
    return col >= 0 && row >= 0 && col < size && row < size ? modules[row * size + col] : 0;
  }
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Approximate camera blur with a small cross-shaped kernel, then sample screen/camera interference.
      const ink = (4 * blackAt(x, y) + blackAt(x - blur, y) + blackAt(x + blur, y)
        + blackAt(x, y - blur) + blackAt(x, y + blur)) / 8;
      const moire = 18 * Math.sin(x * 1.63 + y * 0.37) + 12 * Math.cos(x * 0.44 - y * 1.23);
      const value = 224 - ink * 185 + moire;
      const offset = (y * width + x) * 4;
      data[offset] = data[offset + 1] = data[offset + 2] = value;
      data[offset + 3] = 255;
    }
  }
  return { width, height, data };
}

// The unit environment has no canvas. Use a small bilinear Canvas2D stand-in for the production crop and resize.
export function fixtureCanvas(photo: Pixels) {
  let frame: ImageData;
  const canvas = { width: 0, height: 0, getContext: () => context };
  const context = {
    canvas,
    drawImage(_source: unknown, sx: number, sy: number, sw: number, sh: number, _dx: number, _dy: number, width: number, height: number) {
      const data = new Uint8ClampedArray(width * height * 4);
      const pixel = (x: number, y: number) => photo.data[(y * photo.width + x) * 4];
      for (let y = 0; y < height; y++) {
        const sourceY = Math.min(sh - 1, Math.max(0, (y + 0.5) * sh / height - 0.5)) + sy;
        const y0 = Math.floor(sourceY), y1 = Math.min(sy + sh - 1, y0 + 1);
        for (let x = 0; x < width; x++) {
          const sourceX = Math.min(sw - 1, Math.max(0, (x + 0.5) * sw / width - 0.5)) + sx;
          const x0 = Math.floor(sourceX), x1 = Math.min(sx + sw - 1, x0 + 1);
          const upper = pixel(x0, y0) + (pixel(x1, y0) - pixel(x0, y0)) * (sourceX - x0);
          const lower = pixel(x0, y1) + (pixel(x1, y1) - pixel(x0, y1)) * (sourceX - x0);
          const value = upper + (lower - upper) * (sourceY - y0);
          const offset = (y * width + x) * 4;
          data[offset] = data[offset + 1] = data[offset + 2] = value;
          data[offset + 3] = 255;
        }
      }
      frame = { data, width, height } as ImageData;
    },
    getImageData: () => frame,
  } as unknown as CanvasRenderingContext2D;
  return { canvas, context };
}
