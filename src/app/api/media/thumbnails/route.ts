import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getAccount } from "@/lib/session";
import { freshThumbnails } from "@/lib/thumbnails";

/** Current image links for the posts used by this account's automations: { mediaId: url }. */
export async function GET() {
  const account = await getAccount();
  if (!account) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (account.status === "RECONNECT") return NextResponse.json({});
  const rows = await db.automation.findMany({ where: { accountId: account.id }, select: { mediaIds: true } });
  const ids = [...new Set(rows.flatMap((r) => JSON.parse(r.mediaIds) as string[]))];
  return NextResponse.json(ids.length ? await freshThumbnails(account, ids) : {});
}
