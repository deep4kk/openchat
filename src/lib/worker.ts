import { db } from "./db";
import { processQueue } from "./engine";
import { missingEnv } from "./env";

const INTERVAL_MS = 3000;
const g = globalThis as unknown as { autodmWorker?: NodeJS.Timeout };

/** Drains the send queue in the background for as long as the server runs. */
export function startWorker() {
  if (g.autodmWorker) return;
  const missing = missingEnv();
  if (missing.length) {
    // Stay alive instead of exiting, so a host like Render doesn't restart the worker in a loop.
    // Settings only change on a redeploy, which starts a fresh process.
    const warn = () =>
      console.warn(`[autodm] Worker not started, missing settings: ${missing.join(", ")} (see docs/SETUP.md)`);
    warn();
    g.autodmWorker = setInterval(warn, 10 * 60_000);
    return;
  }
  g.autodmWorker = setInterval(() => {
    processQueue().catch((err) => console.error("[autodm] queue error", err));
  }, INTERVAL_MS);
  console.log("[autodm] Worker started");
}

/** Comments overdue by this much mean the separate worker isn't sending. */
const WORKER_STALLED_MS = 2 * 60_000;

/**
 * Whether this function should send the queue: yes on Vercel, unless DISABLE_VERCEL_DRAIN=1 says a
 * separate worker does it. If that worker has stopped, send anyway instead of leaving people waiting.
 * Both sending at once is safe: only one server at a time sends for an account.
 */
export async function shouldDrainHere() {
  if (!process.env.VERCEL) return false;
  if (process.env.DISABLE_VERCEL_DRAIN !== "1") return true;
  const where = { state: "QUEUED", nextAttemptAt: { lt: new Date(Date.now() - WORKER_STALLED_MS) } };
  const overdue =
    (await db.run.findFirst({ where, select: { id: true } })) ?? (await db.directSend.findFirst({ where, select: { id: true } }));
  if (overdue) console.warn("[autodm] The separate worker isn't sending; sending from Vercel instead");
  return overdue !== null;
}

/**
 * How long after a request started its function may keep starting sends. The rest of Vercel's 300 s
 * (maxDuration) is for finishing the last one, so it isn't cut off halfway.
 */
export const DRAIN_MS = 260_000;

type Drain = { end: number; again: boolean; done: Promise<void> };
/** The loop sending from this process, and the one call waiting to take over when it ends. */
let current: Drain | null = null;
let successor: { end: number; replace: () => void } | null = null;
/** A loop still registered this long after its end is stuck; don't wait for it. */
const STUCK_MS = 30_000;

/**
 * For serverless hosts (Vercel) with no always-on worker: keep sending for up to `ms`
 * after a webhook, so a fresh comment gets its reply once its short human-like delay is over.
 * Anything due later (rate-limit backoff, retries) is picked up by the next webhook or the daily cron.
 *
 * One Vercel server handles many webhooks at once, and they share a handful of database connections.
 * So only one loop runs per server: a call that would outlast it waits, without touching the database,
 * and takes over when it ends. Any other call leaves the work to the loop that is already running.
 */
export async function drainQueueFor(ms: number) {
  const end = Date.now() + ms;
  while (current && Date.now() < current.end + STUCK_MS) {
    current.again = true; // it may be about to stop, having looked before our comment was queued
    if (end <= Math.max(current.end, successor?.end ?? 0)) return;
    successor?.replace();
    if (!(await waitForTurn(current, end))) return;
  }
  if (Date.now() >= end) return;

  const drain: Drain = { end, again: false, done: Promise.resolve() };
  current = drain;
  drain.done = drainLoop(drain).finally(() => {
    if (current === drain) current = null;
  });
  await drain.done;
}

/** True once `running` has ended; false if a longer-lasting call replaced this one or its own time ran out. */
async function waitForTurn(running: Drain, end: number) {
  let timer: NodeJS.Timeout | undefined;
  let me: typeof successor = null;
  const giveUp = new Promise<false>((resolve) => {
    me = successor = { end, replace: () => resolve(false) };
    timer = setTimeout(() => resolve(false), Math.max(0, end - Date.now()));
  });
  try {
    return await Promise.race([running.done.then(() => true), giveUp]);
  } finally {
    clearTimeout(timer);
    if (successor === me) successor = null;
  }
}

async function drainLoop(drain: Drain) {
  const { end } = drain;
  while (Date.now() < end) {
    let wait = 5000;
    drain.again = false;
    try {
      await processQueue(end);
      const first = { where: { state: "QUEUED" }, orderBy: { nextAttemptAt: "asc" }, select: { nextAttemptAt: true } } as const;
      const [next] = [await db.run.findFirst(first), await db.directSend.findFirst(first)]
        .filter((r) => r !== null)
        .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime());
      if (!next || next.nextAttemptAt.getTime() > end) {
        if (drain.again) continue;
        return;
      }
      // Already due means another server is sending it: look in now and then in case that one stops.
      const dueIn = next.nextAttemptAt.getTime() - Date.now();
      if (dueIn > 0) wait = Math.min(5000, dueIn + 100);
    } catch (err) {
      // A busy database must not end the only thing that is sending.
      console.error("[autodm] queue error", err);
    }
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(wait, end - Date.now()))));
  }
}
