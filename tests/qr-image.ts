import QRCode from "qrcode";

export function qrImage(text: string) {
  const qr = QRCode.create([{ data: Buffer.from(text, "ascii"), mode: "byte" }], { errorCorrectionLevel: "M" });
  const scale = 5;
  const margin = 4;
  const width = (qr.modules.size + margin * 2) * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let row = 0; row < qr.modules.size; row++) {
    for (let col = 0; col < qr.modules.size; col++) {
      if (!qr.modules.get(row, col)) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const i = (((row + margin) * scale + dy) * width + (col + margin) * scale + dx) * 4;
          pixels.fill(0, i, i + 3);
        }
      }
    }
  }
  return { pixels, width };
}
