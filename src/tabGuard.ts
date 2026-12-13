/**
 * Only one Ednovera tab works at a time. Web Locks hold the claim; a BroadcastChannel claim stands in on
 * browsers without them. Saved writes are also checked against the owning tab (storage.ts).
 */
export type TabGuard = {
  /** Claims the app if no other tab has it. */
  tryHold(): Promise<boolean>;
  /** Takes the app from the other tab, which is told at once. */
  take(): Promise<void>;
};

const retryMs = 400;

export function createTabGuard(name: string, lost: () => void): TabGuard {
  return navigator.locks ? lockGuard(name, lost, navigator.locks) : channelGuard(name, lost);
}

function lockGuard(name: string, lost: () => void, locks: LockManager): TabGuard {
  function request(options: LockOptions) {
    return new Promise<boolean>(resolve => {
      let held = false;
      locks.request(name, options, lock => {
        if (!lock) return resolve(false);
        held = true;
        resolve(true);
        // Held until this page closes or another tab takes over.
        return new Promise<void>(() => undefined);
      }).catch(() => {
        if (held) lost();
        else resolve(false);
      });
    });
  }
  return {
    async tryHold() {
      if (await request({ ifAvailable: true })) return true;
      // A reload can start before the closing page has let go.
      await new Promise(resolve => setTimeout(resolve, retryMs));
      return request({ ifAvailable: true });
    },
    async take() { await request({ steal: true }); },
  };
}

function channelGuard(name: string, lost: () => void): TabGuard {
  // Without either feature, the owner check on every saved write still protects the records.
  if (typeof BroadcastChannel !== "function") return { tryHold: async () => true, take: async () => undefined };
  const channel = new BroadcastChannel(name);
  let held = false;
  let answered: (() => void) | undefined;
  channel.onmessage = ({ data }) => {
    if (data === "ask" && held) channel.postMessage("held");
    if (data === "held") answered?.();
    if (data === "take" && held) {
      held = false;
      lost();
    }
  };
  return {
    tryHold() {
      return new Promise(resolve => {
        const timer = setTimeout(() => { answered = undefined; held = true; resolve(true); }, retryMs);
        answered = () => { clearTimeout(timer); answered = undefined; resolve(false); };
        channel.postMessage("ask");
      });
    },
    async take() {
      channel.postMessage("take");
      held = true;
    },
  };
}
