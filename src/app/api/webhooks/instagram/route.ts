import { after, NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";
import { safeEqual, verifyMetaSignature } from "@/lib/crypto";
import { receiveWebhook } from "@/lib/engine";
import { DRAIN_MS, drainQueueFor, shouldDrainHere } from "@/lib/worker";

// On Vercel the function stays alive after answering Meta, to send the queued reply (see drainQueueFor).
export const maxDuration = 300;

/** Meta's one-time verification handshake when you register the webhook URL. */
export async function GET(req: NextRequest) {
  const p = req.nextUrl.searchParams;
  if (p.get("hub.mode") === "subscribe" && safeEqual(p.get("hub.verify_token") ?? "", env.webhookVerifyToken)) {
    return new NextResponse(p.get("hub.challenge") ?? "", { status: 200 });
  }
  return new NextResponse("Forbidden", { status: 403 });
}

export async function POST(req: NextRequest) {
  const started = Date.now();
  const raw = await req.text();
  if (!verifyMetaSignature(raw, req.headers.get("x-hub-signature-256"), env.igAppSecret)) {
    return new NextResponse("Invalid signature", { status: 401 });
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return new NextResponse("Bad JSON", { status: 400 });
  }
  // Comments are saved before answering: once Meta gets a 200 it never sends the event again.
  let answerTaps: () => Promise<void>;
  try {
    answerTaps = await receiveWebhook(body);
  } catch (err) {
    console.error("[autodm] webhook not saved, asking Meta to send it again", err);
    return new NextResponse("Try again later", { status: 503 });
  }
  // Answering taps and sending take longer than Meta waits.
  after(async () => {
    await answerTaps();
    // No always-on worker on Vercel (unless DISABLE_VERCEL_DRAIN=1 because a Render worker runs).
    if (await shouldDrainHere()) await drainQueueFor(DRAIN_MS - (Date.now() - started)); // covers reply delays up to 4 minutes
  });
  return NextResponse.json({ ok: true });
}
