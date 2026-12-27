import { after, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { forbidden, getAccount, isSameOrigin } from "@/lib/session";
import { directSendStatus, previewDirectSend, startDirectSend } from "@/lib/direct-send";
import { GraphError } from "@/lib/instagram";
import { drainQueueFor, shouldDrainHere } from "@/lib/worker";

// Reading every comment on a busy reel takes a while, and on Vercel the function keeps sending afterwards.
export const maxDuration = 300;

const url = z.url({ protocol: /^https$/, error: "Enter a full https:// link" }).max(1000);
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }),
  z.object({ action: z.literal("preview"), url }),
  z.object({
    action: z.literal("send"),
    url,
    message: z.string().trim().min(1, "Write a message").max(640),
    buttonLabel: z.string().trim().min(1, "Give the button a label").max(20),
    publicReplies: z.array(z.string().trim().min(1).max(300)).max(20),
  }),
]);

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: Request, { params }: Ctx) {
  if (!isSameOrigin(req)) return forbidden();
  const account = await getAccount();
  if (!account) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = input.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
  const { id } = await params;
  const body = parsed.data;

  try {
    if (body.action === "preview") {
      const preview = await previewDirectSend(account, id, body.url);
      return preview ? NextResponse.json(preview) : NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (body.action === "send") {
      const started = await startDirectSend(account, id, body);
      if (!started) return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    // The open page asks for the status regularly, which also keeps the queue moving on hosts without a worker.
    const waiting = await db.directSend.count({ where: { accountId: account.id, state: "QUEUED", nextAttemptAt: { lte: new Date() } } });
    if (waiting && (await shouldDrainHere())) after(() => drainQueueFor(60_000));
    return NextResponse.json(await directSendStatus(account.id, id));
  } catch (err) {
    if (err instanceof GraphError && err.isAuth) {
      return NextResponse.json({ error: "Instagram login expired. Reconnect Instagram and try again." }, { status: 409 });
    }
    console.error("[autodm] send link failed", err);
    const message = err instanceof GraphError ? `Instagram said: ${err.message}` : "Something went wrong. Try again; people already queued won't be queued twice.";
    return NextResponse.json({ error: message.slice(0, 300) }, { status: 502 });
  }
}
