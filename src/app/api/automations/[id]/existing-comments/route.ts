import { after, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { forbidden, getAccount, isSameOrigin } from "@/lib/session";
import { queueExistingComments } from "@/lib/engine";
import { GraphError } from "@/lib/instagram";
import { DRAIN_MS, drainQueueFor, shouldDrainHere } from "@/lib/worker";

// On Vercel the function keeps sending the spaced-out replies after answering (see drainQueueFor).
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/** Queues the comments that were already on the automation's posts (last 7 days). */
export async function POST(req: Request, { params }: Ctx) {
  const started = Date.now();
  if (!isSameOrigin(req)) return forbidden();
  const account = await getAccount();
  if (!account) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const automation = await db.automation.findFirst({ where: { id: (await params).id, accountId: account.id } });
  if (!automation) return NextResponse.json({ error: "Not found" }, { status: 404 });

  try {
    const result = await queueExistingComments(account, automation.id);
    if (result.queued && (await shouldDrainHere())) {
      after(() => drainQueueFor(DRAIN_MS - (Date.now() - started)));
    }
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof GraphError && err.isAuth) {
      return NextResponse.json({ error: "Instagram login expired. Reconnect Instagram and try again." }, { status: 409 });
    }
    // Instagram's own explanation helps; anything else (database, decryption…) stays in the server log.
    console.error("[autodm] existing comments failed", err);
    const message = err instanceof GraphError ? `Couldn't load the existing comments: ${err.message}` : "Couldn't load the existing comments. Try again; the server log has the details.";
    return NextResponse.json({ error: message.slice(0, 300) }, { status: 502 });
  }
}
