import { readSheet } from "./reader";
import { loadPhoto } from "../photo";

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error("Missing element on the reader test page.");
  return node as T;
}

const picker = element<HTMLInputElement>("file");
const canvas = element<HTMLCanvasElement>("photo");
const status = element<HTMLParagraphElement>("status");
const identity = element<HTMLParagraphElement>("identity");
const panel = element<HTMLElement>("result");
const items = element<HTMLOListElement>("items");
let selection = 0;

async function openPhoto(file: File, current: number) {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("This browser cannot read the photo.");
  const picture = await loadPhoto(file);
  try {
    if (current !== selection) return;
    canvas.width = picture.width;
    canvas.height = picture.height;
    context.drawImage(picture.image, 0, 0);
  } finally {
    picture.release();
  }

  canvas.hidden = false;
  const reading = readSheet(context.getImageData(0, 0, canvas.width, canvas.height));
  if (!reading.ok) {
    status.textContent = reading.message;
    return;
  }
  const review = reading.items.filter(item => item.confidence === "check").length;
  status.textContent = `${reading.config.items} items · ${review} to check · ${Math.round(reading.ms)} ms`;
  if (reading.qr) {
    identity.textContent = reading.qr.status === "read" ? reading.qr.text : reading.qr.message;
  } else if (reading.classNumber?.number) {
    identity.textContent = `Class number ${reading.classNumber.digits.map(digit => digit.digit).join("")}`;
  } else {
    identity.textContent = reading.classNumber?.confidence === "check" ? "Check the class-number block." : "Class-number block is blank.";
  }
  items.replaceChildren(...reading.items.map((item, index) => {
    const row = document.createElement("li");
    row.dataset.confidence = item.confidence;
    const answer = item.answer === "-" ? "blank" : item.answer === "*" ? "multiple" : item.answer;
    row.textContent = `${index + 1}. ${answer}${item.confidence === "check" ? " (check)" : ""}`;
    return row;
  }));
  panel.hidden = false;
}

picker.addEventListener("change", () => {
  const current = ++selection;
  const file = picker.files?.[0];
  panel.hidden = canvas.hidden = true;
  status.textContent = file ? "Reading the photo…" : "The photo is read on this device.";
  if (file) {
    void openPhoto(file, current).catch(() => {
      if (current === selection) status.textContent = "Could not open this photo. Choose a supported image file.";
    });
  }
});
