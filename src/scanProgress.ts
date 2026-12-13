export const stallMs = 8_000;
export const newCodeMessage = "A new code was shown. Starting again.";
export const newerEnvelope = "This code comes from a newer Ednovera. Update the phone app (it updates itself when you reload) and scan again.";

/** An Ednovera envelope (`EDNSET`, `EDNANS`, `EDNSCR`) with a version above the ones this app reads. */
export const isNewerEnvelope = (text: string) => Number(/^(?:EDNSET|EDNANS|EDNSCR)(\d+)\./.exec(text)?.[1]) > 2;

/** `part 3`, `parts 1 and 3`, `parts 2–5 and 9`. */
export function partNames(missing: readonly number[]) {
  const runs: [number, number][] = [];
  for (const n of missing) {
    const last = runs.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else runs.push([n, n]);
  }
  const names = runs.flatMap(([from, to]) => to - from > 1 ? [`${from}–${to}`] : from === to ? [`${from}`] : [`${from}`, `${to}`]);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
  return `${missing.length === 1 ? "part" : "parts"} ${list}`;
}

export const waitingMessage = (count: number, total: number, missing: readonly number[]) =>
  `Got ${count} of ${total}. Waiting for ${partNames(missing)}.`;

export const stalledMessage = (missing: readonly number[]) =>
  `Still missing ${partNames(missing)}. Keep the phone on the Ednovera screen, or tap Start over.`;

/** Calls `stalled` once when `progress` has not been called again for 8 seconds. */
export function createStallTimer(stalled: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => clearTimeout(timer);
  return {
    stop,
    progress() {
      stop();
      timer = setTimeout(stalled, stallMs);
    },
  };
}
