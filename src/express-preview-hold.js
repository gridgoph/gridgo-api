// A `POST /express/preview` that finds its preparation still running used to
// answer `202` at once, leaving the app to ask again on its own timer (every
// 1.5 s in released builds). The request now waits here, for a bounded time
// and outside any database transaction or connection, and is answered the
// moment the preparation settles. The response contract is unchanged: `200`
// when every file settled, `202` when the wait ran out.

const boundedInteger = (value, fallback, max) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? Math.min(number, max) : fallback;
};

export function createExpressPreviewHold({
  env = process.env,
  // Backstop for a preparation another API process finished: one keyed read, no transaction.
  stillPending = null,
  clock = () => performance.now(),
} = {}) {
  // Twice the 1.5 s the released apps wait between asks: a request that waits
  // a whole multiple of that interval never learns the result later than an
  // app polling without the wait would have.
  const holdMs = boundedInteger(env.EXPRESS_PREVIEW_HOLD_MS, 3000, 6000);
  const probeMs = Math.max(50, boundedInteger(env.EXPRESS_PREVIEW_HOLD_PROBE_MS, 250, 5000));
  const maxHeld = boundedInteger(env.EXPRESS_PREVIEW_HOLD_MAX, 200, 10000);
  const waiters = new Map();
  let held = 0;

  /** The colour worker settled a preparation of this file (ready or failed). */
  function settled(fileId) {
    const set = waiters.get(fileId);
    if (!set) return;
    waiters.delete(fileId);
    for (const wake of set) wake('settled');
  }

  /**
   * Resolves `'settled'` when a preparation of any listed file settles,
   * `'probe'` when the backstop read finds none of them pending any more,
   * `'aborted'` when the client went away, or `'timeout'` after `ms`.
   */
  function wait(fileIds, ms, { signal = null } = {}) {
    const ids = [...new Set(fileIds)].filter(id => typeof id === 'string' && id);
    if (!ids.length || !(ms > 0)) return Promise.resolve('timeout');
    return new Promise(resolve => {
      let finished = false, timer = null, probe = null;
      const wake = reason => {
        if (finished) return;
        finished = true;
        held--;
        clearTimeout(timer);
        clearTimeout(probe);
        signal?.removeEventListener('abort', onAbort);
        for (const id of ids) {
          const set = waiters.get(id);
          if (!set) continue;
          set.delete(wake);
          if (!set.size) waiters.delete(id);
        }
        resolve(reason);
      };
      const onAbort = () => wake('aborted');
      held++;
      for (const id of ids) {
        let set = waiters.get(id);
        if (!set) waiters.set(id, set = new Set());
        set.add(wake);
      }
      // Keep the bounded hold timer ref'd until wake() clears it so awaiting
      // wait() never leaves a pending promise when no other handle is ref'd.
      timer = setTimeout(() => wake('timeout'), ms);
      const scheduleProbe = () => {
        if (!stillPending || finished) return;
        probe = setTimeout(async () => {
          let pending = true;
          try { pending = await stillPending(ids); } catch { /* the timeout still answers */ }
          if (!pending) wake('probe');
          else scheduleProbe();
        }, probeMs);
        probe.unref?.();
      };
      scheduleProbe();
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort);
    });
  }

  /** A per-request budget: the whole hold, however many times the read runs again. */
  function budget() {
    const deadline = clock() + holdMs;
    return { remaining: () => Math.max(0, deadline - clock()) };
  }

  return {
    holdMs,
    settled,
    wait,
    budget,
    canHold: () => holdMs > 0 && held < maxHeld,
    held: () => held,
  };
}
