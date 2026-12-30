import { db } from "./db";
import { parseAutomation } from "./automation-schema";
import { askedWord } from "./caption";
import { isExpired } from "./thumbnails";
import type { AutomationRow } from "@/components/AutomationsView";
import type { FeedRun } from "@/components/ActivityFeed";
import type { Automation, Prisma } from "@prisma/client";

const DAY_MS = 86_400_000;
export const CHART_DAYS = 30;
const TOP_DAYS = 14;

/** Runs per automation and state. Counting a column counts its non-null values. */
const countRuns = (where: Prisma.RunWhereInput) =>
  db.run.groupBy({
    by: ["automationId", "state"],
    where,
    _count: { _all: true, privateRepliedAt: true, lastUserMessageAt: true, linkClickedAt: true, followGainedAt: true },
  });
type Counts = Awaited<ReturnType<typeof countRuns>>;

function totals(counts: Counts, automationId?: string) {
  const mine = automationId ? counts.filter((c) => c.automationId === automationId) : counts;
  const sum = (metric: keyof Counts[number]["_count"]) => mine.reduce((n, c) => n + c._count[metric], 0);
  return {
    runs: sum("_all"),
    dmsSent: sum("privateRepliedAt"),
    taps: sum("lastUserMessageAt"),
    delivered: mine.filter((c) => c.state === "DELIVERED").reduce((n, c) => n + c._count._all, 0),
    clicks: sum("linkClickedAt"),
    followers: sum("followGainedAt"),
  };
}

/** Only what the pages render crosses over to the browser. */
function toCard(row: Automation, counts: Counts): AutomationRow {
  const a = parseAutomation(row);
  const saved = a.mediaPreview[0]?.thumbnail;
  return {
    id: a.id,
    name: a.name,
    active: a.active,
    where: a.mediaScope === "ALL_MEDIA" ? "All posts" : `${a.mediaIds.length} post${a.mediaIds.length === 1 ? "" : "s"}`,
    trigger: a.triggerType === "ANY_COMMENT" ? "Any comment" : a.keywords.join(", "),
    word: (a.triggerType === "KEYWORDS" ? a.keywords[0]?.toUpperCase() : undefined) ?? askedWord([a.mediaPreview[0]?.caption, a.name]),
    mediaId: a.mediaIds[0] ?? null,
    thumbnail: saved && !isExpired(saved) ? saved : null,
    followGate: a.askToFollow,
    createdAt: a.createdAt.toISOString(),
    ...totals(counts, a.id),
  };
}

export async function automationCards(accountId: string) {
  const [rows, counts] = await Promise.all([
    db.automation.findMany({ where: { accountId }, orderBy: { createdAt: "desc" } }),
    countRuns({ accountId }),
  ]);
  return rows.map((r) => toCard(r, counts));
}

export async function latestRuns(accountId: string, take: number): Promise<FeedRun[]> {
  const runs = await db.run.findMany({
    where: { accountId },
    orderBy: { createdAt: "desc" },
    take,
    include: { automation: { select: { name: true } } },
  });
  return runs.map((r) => ({
    id: r.id,
    username: r.username,
    igsid: r.igsid,
    commentText: r.commentText,
    state: r.state,
    error: r.error,
    followAttempts: r.followAttempts,
    followGainedAt: r.followGainedAt?.toISOString() ?? null,
    linkClicks: r.linkClicks,
    createdAt: r.createdAt.toISOString(),
    automationId: r.automationId,
    automationName: r.automation?.name ?? "Deleted automation",
  }));
}

/** One hour of activity: [start in ms, comments, links sent, new followers]. Hours, so the browser can add them up into its own days. */
export type Hour = [number, number, number, number];

export async function hourlyActivity(accountId: string, days = CHART_DAYS): Promise<Hour[]> {
  const since = new Date(Date.now() - days * DAY_MS);
  type Row = { hour: Date | number | bigint; runs: number | bigint; links: number | bigint; followers: number | bigint };
  const rows = /^postgres(ql)?:\/\//.test(process.env.DATABASE_URL ?? "")
    ? await db.$queryRaw<Row[]>`
        SELECT date_trunc('hour', "createdAt") AS hour, COUNT(*) AS runs,
               SUM(CASE WHEN "state" = 'DELIVERED' THEN 1 ELSE 0 END) AS links, COUNT("followGainedAt") AS followers
        FROM "Run" WHERE "accountId" = ${accountId} AND "createdAt" >= ${since} GROUP BY 1 ORDER BY 1`
    : // SQLite keeps dates as milliseconds.
      await db.$queryRaw<Row[]>`
        SELECT ("createdAt" / 3600000) * 3600000 AS hour, COUNT(*) AS runs,
               SUM(CASE WHEN "state" = 'DELIVERED' THEN 1 ELSE 0 END) AS links, COUNT("followGainedAt") AS followers
        FROM "Run" WHERE "accountId" = ${accountId} AND "createdAt" >= ${since} GROUP BY 1 ORDER BY 1`;
  return rows.map((r) => [r.hour instanceof Date ? r.hour.getTime() : Number(r.hour), Number(r.runs), Number(r.links), Number(r.followers)]);
}

export async function overview(accountId: string) {
  const [counts, recentCounts, hours, latest] = await Promise.all([
    countRuns({ accountId }),
    countRuns({ accountId, createdAt: { gte: new Date(Date.now() - TOP_DAYS * DAY_MS) } }),
    hourlyActivity(accountId),
    latestRuns(accountId, 6),
  ]);
  const best = [...new Set(recentCounts.map((c) => c.automationId))]
    .map((id) => ({ id, ...totals(recentCounts, id) }))
    .filter((t) => t.delivered > 0)
    .sort((a, b) => b.delivered - a.delivered || b.followers - a.followers)
    .slice(0, 5);
  const rows = await db.automation.findMany({ where: { accountId, id: { in: best.map((b) => b.id) } } });
  const top = best.flatMap((b) => rows.filter((r) => r.id === b.id).map((r) => toCard(r, recentCounts)));
  return { all: totals(counts), hours, latest, top, topDays: TOP_DAYS };
}
