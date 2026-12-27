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
 * For serverless hosts (Vercel) with no always-on worker: keep sending for up to `ms`
 * after a webhook, so a fresh comment gets its reply once its short human-like delay is over.
 * Anything due later (rate-limit backoff, retries) is picked up by the next webhook or the daily cron.
 */
export async function drainQueueFor(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    let wait = 5000;
    try {
      await processQueue(end);
      const first = { where: { state: "QUEUED" }, orderBy: { nextAttemptAt: "asc" }, select: { nextAttemptAt: true } } as const;
      const [next] = [await db.run.findFirst(first), await db.directSend.findFirst(first)]
        .filter((r) => r !== null)
        .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime());
      if (!next || next.nextAttemptAt.getTime() > end) return;
      // Already due means another server is sending it: look in now and then in case that one stops.
      const dueIn = next.nextAttemptAt.getTime() - Date.now();
      if (dueIn > 0) wait = Math.min(5000, dueIn + 100);
    } catch (err) {
      // A busy database must not end the only thing that is sending.
      console.error("[autodm] queue error", err);
    }
    await new Promise((r) => setTimeout(r, wait));
  }
}
