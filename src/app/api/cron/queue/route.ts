import { after, NextResponse, type NextRequest } from "next/server";
import { safeEqual } from "@/lib/crypto";
import { drainQueueFor } from "@/lib/worker";

export const maxDuration = 60;

/**
 * Sends retries and backoffs no webhook picked up. Vercel calls it daily (see vercel.json); a scheduler
 * calling it every minute keeps the queue moving at all times (see docs/DEPLOY.md). Answers right away,
 * so that scheduler doesn't have to wait for the sending.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
    return new NextResponse("Unauthorized", { status: 401 });
  }
  after(() => drainQueueFor(20_000));
  return NextResponse.json({ ok: true });
}
