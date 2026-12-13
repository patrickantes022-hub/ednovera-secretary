// V21-E: the phone half of the answer-sheet end-to-end test. No camera, no paper, fictional data only.
//
// Reads the fixtures the Rust test `write_answer_sheets_e2e_fixtures` wrote (session QR JSON and what every learner shades),
// draws each sheet from the shared layout (`sheetSvg`), "photographs" it with realistic damage (the synth helpers of the OMR tests),
// reads the photo with the phone's real reader (`readSheet`), matches the learner and builds the encrypted answers file with the
// phone's own code (`answerReview`, `format`). Writes `answers-personal.ednatt.txt`, `answers-master.ednatt.txt` and `run-report.json`
// next to the fixtures. The Rust test `the_answer_sheet_chain_end_to_end` then imports those files.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.resolve(root, "../app/src-tauri/tests/fixtures/answer_sheets_e2e");
const read = name => JSON.parse(readFileSync(path.join(dir, name), "utf8"));

let sessionsFile, expectedFile;
try {
  sessionsFile = read("sessions.json");
  expectedFile = read("expected.json");
} catch {
  console.error("sessions.json / expected.json are missing: run `cargo test --lib -- --ignored write_answer_sheets_e2e_fixtures` first.");
  process.exit(2);
}

const server = await createServer({
  root, configFile: false, appType: "custom", logLevel: "error",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
const load = file => server.ssrLoadModule(file);
const [{ readSheet }, { buildLayout, LETTERS }, { sheetSvg }, review, format, synth, { makeRng }] = await Promise.all([
  load("/src/omr/reader.ts"), load("/src/omr/layout.ts"), load("/src/omr/sheetSvg.ts"), load("/src/answerReview.ts"),
  load("/src/format.ts"), load("/tests/unit/omr/helpers/synth.ts"), load("/tests/unit/omr/helpers/rng.ts"),
]);
const { matchLearner, learnerIdentity, alreadyScanned, prepareReview, resolveItem, reviewedAnswers } = review;
const { AnswerSessionScanner, encryptAnswers, answersText } = format;

// The conditions of the task. `fill` is how the learner shades (black pen or pencil); the rest is the photo.
const CONDITIONS = [
  ["normal", { fill: "dark" }],
  ["pencil-grey", { fill: "pencil", noise: 2 }],
  ["soft-shadow", { fill: "pencil", shadow: 0.5, gradient: 0.15, noise: 1.6 }],
  ["dim", { gain: 0.45, noise: 2.2, fill: "pencil" }],
  ["tilt-8-degrees", { rot: 8, keystone: 0.16, tilt: 0.11, fill: "pencil", clutter: true }],
  ["slight-bend", { bend: 1.65, fill: "pencil", keystone: 0.05 }],
];
const HARD_SHADOW = { hardShadow: true, fill: "pencil" };

const stats = {};
const bump = (condition, field, by = 1) => {
  const row = (stats[condition] ??= { sheets: 0, refused: 0, sureCorrect: 0, check: 0, wrongSure: 0, finalWrong: 0, qrRead: 0, qrUnreadable: 0 });
  row[field] += by;
};
const problems = [];
const log = [];

function mark(letter) {
  if (letter === "-") return null;
  if (letter === "*") return [0, 1];
  return LETTERS.indexOf(letter);
}

/** Draws the sheet with the shared printer code and checks it holds exactly what the reader and the photo helpers expect. */
function drawSheet(config, details, label) {
  const svg = sheetSvg(config, details);
  const layout = buildLayout(config);
  const bubbles = [...layout.columns.flatMap(c => c.items.flatMap(i => i.bubbles)), ...layout.classDigits.flatMap(g => g.bubbles)];
  const fixed = list => list.map(n => Number(n).toFixed(3)).join();
  const circles = [...svg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g)].map(m => fixed(m.slice(1))).sort();
  const wanted = bubbles.map(b => fixed([b.x, b.y, b.r])).sort();
  if (circles.length !== wanted.length || circles.some((c, i) => c !== wanted[i])) problems.push(`${label}: the sheet's bubbles differ from the layout`);
  if (config.kind === "PERSONAL") {
    const slot = svg.match(/data-qr-text="([^"]*)"/)?.[1];
    if (slot !== details.qrText) problems.push(`${label}: the learner QR slot does not hold the learner's QR text`);
  }
}

/** The teacher's part on the phone: for each answer to check, pick what the learner really shaded. */
function teacherPicks(items, expected) {
  const reviewItems = prepareReview(items);
  reviewItems.forEach((item, index) => {
    if (!item.pending) return;
    const wanted = expected[index];
    resolveItem(item, LETTERS.includes(wanted) ? wanted : undefined);
  });
  return reviewedAnswers(reviewItems);
}

function smudgeQr(paper, config) {
  const { x, y, size } = buildLayout(config).qrArea;
  const { ink, w, ppm } = paper;
  for (let row = Math.round((y + 0.25 * size) * ppm); row < Math.round((y + 0.72 * size) * ppm); row++) {
    for (let col = Math.round(x * ppm); col < Math.round((x + size) * ppm); col++) ink[row * w + col] = 1;
  }
}

let seedCounter = 7000;
function photograph(config, learner, setId, condition, { smudge = false } = {}) {
  const rng = makeRng(seedCounter++);
  const truth = {
    config,
    answers: [...learner.answers].map(mark),
    classNumber: config.kind === "MASTER" ? String(learner.shadedNumber).padStart(3, "0") : "",
    qr: config.kind === "PERSONAL" ? `EDNSHT1.${setId}.${learner.code}` : undefined,
  };
  const paper = synth.renderPaper(truth, condition.fill ?? "dark", rng);
  if (smudge) smudgeQr(paper, config);
  return synth.renderPhoto(paper, condition, rng);
}

for (const label of ["personal", "master"]) {
  const scanner = new AnswerSessionScanner();
  let session;
  for (const part of sessionsFile[label].parts) session = scanner.read(part)?.session ?? session;
  if (!session) throw new Error(`${label}: the session QR parts did not rebuild a session`);
  if (JSON.stringify(session) !== JSON.stringify(JSON.parse(sessionsFile[label].json))) throw new Error(`${label}: the rebuilt session differs from its JSON`);
  const config = { items: session.items, choices: session.choices, kind: session.sheet };
  const learners = expectedFile[label].learners;
  const sectionLabel = code => session.sections.find(section => section.i === code)?.l;
  const test = { session, sheets: [] };
  let counter = 0;

  function phoneScan(learner, raster, conditionName, section) {
    bump(conditionName, "sheets");
    const result = readSheet(raster, config);
    if (!result.ok) {
      bump(conditionName, "refused");
      log.push({ set: label, learner: `${learner.section}${learner.index}`, condition: conditionName, refused: result.reason });
      return { refused: result.reason };
    }
    if (result.qr) bump(conditionName, result.qr.status === "read" ? "qrRead" : "qrUnreadable");
    const match = matchLearner(session, result, section);
    const sendUnmatched = Boolean(match.unmatched) && (!learner.inSession || learner.role === "wrong-number");
    let identity;
    if (match.kind === "other-test") throw new Error("a sheet of this test was taken for another test");
    if (match.kind === "matched") {
      const same = label === "personal" ? match.learner.c === learner.code : match.learner.s === learner.sectionCode && match.learner.k === learner.classNumber;
      if (!same) problems.push(`${label} ${learner.section}${learner.index}: matched to the wrong learner (${conditionName})`);
      identity = learnerIdentity(session, match.learner);
    } else if (sendUnmatched) {
      identity = match.unmatched; // the teacher cannot find the learner in the list: "Send unmatched"
    } else {
      const chosen = session.learners.find(l => (label === "personal" ? l.c === learner.code : l.s === learner.sectionCode && l.k === learner.classNumber));
      if (!chosen) throw new Error(`${label} ${learner.section}${learner.index}: the teacher cannot find the learner on the phone`);
      identity = learnerIdentity(session, chosen); // chosen by hand from the list
    }
    const duplicate = alreadyScanned(test.sheets, identity); // the phone says "Already scanned"; the teacher keeps both
    for (const [index, item] of result.items.entries()) {
      const wanted = learner.answers[index];
      if (item.confidence === "check") bump(conditionName, "check");
      else if (item.answer === wanted) bump(conditionName, "sureCorrect");
      else {
        bump(conditionName, "wrongSure");
        problems.push(`${label} ${learner.section}${learner.index} item ${index + 1}: read ${item.answer}, shaded ${wanted}, and was SURE (${conditionName})`);
      }
    }
    const a = teacherPicks(result.items, learner.answers);
    for (let index = 0; index < a.length; index++) if (a[index] !== learner.answers[index]) bump(conditionName, "finalWrong");
    test.sheets.push({ ...identity, a });
    log.push({
      set: label, learner: `${learner.section}${learner.index}`, condition: conditionName, duplicate,
      how: match.kind === "matched" ? "matched" : sendUnmatched ? "sent unmatched" : "picked by hand",
    });
    return { saved: true };
  }

  for (const learner of learners.filter(l => l.answers !== null)) {
    const section = label === "master" ? learner.sectionCode : undefined;
    const where = `${label} ${learner.section}${learner.index}`;
    const details = {
      subject: "General Chemistry 1", term: label === "personal" ? 2 : 3, test: "Term Exam",
      section: sectionLabel(learner.sectionCode), name: learner.name,
      ...(config.kind === "PERSONAL" ? { classNumber: learner.classNumber, qrText: `EDNSHT1.${session.set}.${learner.code}` } : {}),
    };
    drawSheet(config, details, where);
    const [name, condition] = CONDITIONS[counter++ % CONDITIONS.length];
    if (learner.role === "arm-shadow") {
      const first = phoneScan(learner, photograph(config, learner, session.set, HARD_SHADOW), "hard-arm-shadow", section);
      if (!first.refused) problems.push(`${where}: the hard arm shadow was NOT refused`);
      phoneScan(learner, photograph(config, learner, session.set, CONDITIONS[0][1]), "hard-arm-shadow-retaken-clean", section);
    } else if (learner.role === "smudged-qr") {
      const taken = phoneScan(learner, photograph(config, learner, session.set, CONDITIONS[0][1], { smudge: true }), "smudged-qr", section);
      if (taken.refused) problems.push(`${where}: the smudged-QR sheet was refused instead of read`);
    } else if (learner.role === "scanned-twice") {
      phoneScan(learner, photograph(config, learner, session.set, condition), name, section);
      const [secondName, secondCondition] = CONDITIONS[counter++ % CONDITIONS.length];
      phoneScan(learner, photograph(config, learner, session.set, secondCondition), `${secondName}-second-scan`, section);
    } else {
      phoneScan(learner, photograph(config, learner, session.set, condition), name, section);
    }
  }

  const noise = makeRng(900 + (label === "master" ? 1 : 0));
  const nonce = Uint8Array.from({ length: 24 }, () => Math.floor(noise() * 256));
  writeFileSync(path.join(dir, `answers-${label}.ednatt.txt`), answersText(encryptAnswers(session, test.sheets, nonce)));
  console.log(`${label}: ${test.sheets.length} sheets in the answers file`);
}

const totals = { sheets: 0, refused: 0, sureCorrect: 0, check: 0, wrongSure: 0, finalWrong: 0 };
for (const row of Object.values(stats)) for (const key of Object.keys(totals)) totals[key] += row[key];
const report = {
  about: "Fictional data only. Written by secretary-app/scripts/e2e-answer-sheets.mjs. Counts are items; wrongSure must be 0.",
  totals, perCondition: stats, problems, scans: log,
};
writeFileSync(path.join(dir, "run-report.json"), JSON.stringify(report, null, 2) + "\n");
console.table(stats);
console.log(totals);
await server.close();
if (problems.length || totals.wrongSure || totals.finalWrong) {
  console.error(problems.join("\n") || "wrong answers in the final files");
  process.exit(1);
}
