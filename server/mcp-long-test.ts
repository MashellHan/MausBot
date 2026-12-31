/** How long one request waits for an MCP server's test before it is answered without the result. Clients and proxies on the
 * way give up on a request by themselves: a phone's card answer after 20 seconds, the paired-computer proxy after 30. */
const ANSWER_WITHIN_MS = 8_000;
/** How long a result nobody was waiting for is kept for the request that asks next. */
const KEEP_RESULT_MS = 10_000;
/** How long an in-flight test runs with no waiting caller after returning `"pending"` before it is aborted. */
const DEFAULT_ABANDON_AFTER_MS = 15_000;

export interface LongTestsOptions {
  abandonAfterMs?: number;
}

export interface LongTests<T> {
  (key: string, closed: AbortSignal, start: (signal: AbortSignal) => Promise<T>, name?: string): Promise<T | "pending">;
  cancel(name: string): void;
}

export async function orPending<T>(work: Promise<T>): Promise<T | "pending"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"pending">((resolve) => {
    timer = setTimeout(resolve, ANSWER_WITHIN_MS, "pending");
    timer.unref?.();
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Tests that outlast one request. The next request with the same `key` joins the test instead of starting another, and a
 * test stops when the connection of the only request waiting for it closes, when no caller polls again within
 * `abandonAfterMs`, or when its server is edited or removed via `cancel(name)`. */
export function createLongTests<T>(options: LongTestsOptions = {}): LongTests<T> {
  const abandonAfterMs = options.abandonAfterMs ?? DEFAULT_ABANDON_AFTER_MS;
  type Run = {
    key: string;
    name?: string;
    result: Promise<T>;
    waiting: number;
    settled: boolean;
    stop: AbortController;
    keepTimer?: ReturnType<typeof setTimeout>;
    abandonTimer?: ReturnType<typeof setTimeout>;
  };
  const runs = new Map<string, Run>();
  const forget = (run: Run) => {
    clearTimeout(run.keepTimer);
    clearTimeout(run.abandonTimer);
    run.keepTimer = undefined;
    run.abandonTimer = undefined;
    if (runs.get(run.key) === run) runs.delete(run.key);
  };
  const runTest = async (
    key: string,
    closed: AbortSignal,
    start: (signal: AbortSignal) => Promise<T>,
    name?: string,
  ): Promise<T | "pending"> => {
    if (closed.aborted) return "pending";
    const stop = new AbortController();
    const run: Run = runs.get(key) ?? { key, name, result: start(stop.signal), waiting: 0, settled: false, stop };
    if (run.stop === stop) {
      runs.set(key, run);
      const keep = () => {
        run.settled = true;
        clearTimeout(run.abandonTimer);
        run.abandonTimer = undefined;
        if (runs.get(key) !== run) return;
        run.keepTimer = setTimeout(() => forget(run), KEEP_RESULT_MS);
        run.keepTimer.unref?.();
      };
      run.result.then(keep, keep);
    } else {
      if (name !== undefined && run.name === undefined) run.name = name;
      clearTimeout(run.abandonTimer);
      run.abandonTimer = undefined;
    }
    run.waiting += 1;
    const leave = () => {
      run.waiting -= 1;
      if (run.waiting) return;
      forget(run);
      run.stop.abort();
    };
    closed.addEventListener("abort", leave, { once: true });
    let returnedPending = false;
    try {
      const answer = await orPending(run.result);
      if (answer !== "pending") forget(run);
      else returnedPending = true;
      return answer;
    } catch (error) {
      forget(run);
      throw error;
    } finally {
      closed.removeEventListener("abort", leave);
      if (!closed.aborted) {
        run.waiting -= 1;
        if (returnedPending && run.waiting === 0 && !run.settled && runs.get(key) === run) {
          clearTimeout(run.abandonTimer);
          run.abandonTimer = setTimeout(() => {
            if (runs.get(key) !== run || run.waiting > 0 || run.settled) return;
            forget(run);
            run.stop.abort();
          }, abandonAfterMs);
          run.abandonTimer.unref?.();
        }
      }
    }
  };
  const cancel = (name: string) => {
    for (const run of runs.values()) {
      if (run.name !== name && run.key !== name) continue;
      forget(run);
      run.stop.abort();
    }
  };
  return Object.assign(runTest, { cancel });
}
