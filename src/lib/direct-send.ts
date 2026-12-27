/**
 * "Send a link to everyone who commented": started by hand from an automation's page, for its posts only.
 * This file works out who can be reached and queues them; engine.ts sends the queue.
 *
 * Instagram allows a DM to a commenter in two cases, and nothing else:
 *  - they tapped a button in our DM less than 24 hours ago (a normal message), or
 *  - they left a comment in the last 7 days that hasn't had its one private reply yet.
 * Everyone else can only get a public reply that asks them to tap the button or comment again.
 */
import type { Account, Prisma } from "@prisma/client";
import { db } from "./db";
import { parseAutomation } from "./automation-schema";
import { listComments, tokenFor } from "./instagram";
import { pickRandom } from "./matching";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Private replies must go out within 7 days of the comment; stop a little earlier. */
export const PRIVATE_REPLY_WINDOW = 7 * DAY - 6 * 60 * MINUTE;
const MESSAGE_WINDOW = DAY - 5 * MINUTE;
const PUBLIC_REPLY_FOR = 3 * DAY;
const MAX_PAGES_PER_MEDIA = 200; // 10,000 comments
const CHUNK = 400;
/** States of a comment whose DM never went out (ABANDONED: the automation was paused), as long as privateRepliedAt is empty. */
const NOT_SENT = ["QUEUED", "DIRECT", "FAILED", "EXPIRED", "ABANDONED"];

/** Compared by username too: Instagram can report the account under another ID than the one webhooks are addressed to. */
export const isOwnComment = (account: Account, from?: { id?: string; username?: string }) =>
  (from?.id !== undefined && [account.igUserId, account.igScopedId].includes(from.id)) ||
  from?.username?.toLowerCase() === account.username.toLowerCase();

type Comment = { commentId: string; text: string; mediaId: string; at: Date };
type Person = { igsid: string; username?: string; latest: Comment; unanswered?: Comment };
type Target = Person & { comment: Comment; dmUserId?: string; expiresAt: Date };

export type DirectSendInput = { url: string; message: string; buttonLabel: string; publicReplies: string[] };

async function plan(account: Account, automationId: string, url: string) {
  const row = await db.automation.findFirst({ where: { id: automationId, accountId: account.id } });
  if (!row) return null;
  const automation = parseAutomation(row);
  if (automation.mediaScope !== "SPECIFIC_MEDIA") return null;

  const now = Date.now();
  const [runs, tapped, earlier, token] = await Promise.all([
    db.run.findMany({
      where: { accountId: account.id, mediaId: { in: automation.mediaIds } },
      select: { commentId: true, commentText: true, mediaId: true, igsid: true, username: true, state: true, privateRepliedAt: true, createdAt: true },
    }),
    db.run.findMany({
      where: { accountId: account.id, lastUserMessageAt: { gt: new Date(now - MESSAGE_WINDOW) } },
      orderBy: { lastUserMessageAt: "asc" }, // the newest tap ends up in the map
      select: { igsid: true, dmUserId: true, lastUserMessageAt: true },
    }),
    db.directSend.findMany({ where: { automationId, url }, select: { igsid: true, channel: true, state: true } }),
    tokenFor(account),
  ]);

  const people = new Map<string, Person>();
  const add = (igsid: string, username: string | undefined, comment: Comment, answered: boolean) => {
    const p = people.get(igsid) ?? { igsid, username, latest: comment };
    p.username ??= username;
    if (comment.at > p.latest.at) p.latest = comment;
    const inWindow = now - comment.at.getTime() < PRIVATE_REPLY_WINDOW;
    if (!answered && inWindow && (!p.unanswered || comment.at > p.unanswered.at)) p.unanswered = comment;
    people.set(igsid, p);
  };

  // A comment's one private reply is gone once a DM went out for it; SENDING means it is going out right now.
  const answered = new Map(
    runs.map((r) => [r.commentId, r.privateRepliedAt !== null || !NOT_SENT.includes(r.state)]),
  );
  for (const r of runs) {
    add(r.igsid, r.username ?? undefined, { commentId: r.commentId, text: r.commentText, mediaId: r.mediaId, at: r.createdAt }, answered.get(r.commentId)!);
  }
  /** Comments Instagram returns without saying who wrote them. */
  let unknown = 0;
  for (const mediaId of automation.mediaIds) {
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES_PER_MEDIA; page++) {
      const res = await listComments(token, mediaId, after);
      for (const c of res.data) {
        const username = c.from?.username ?? c.username;
        if (isOwnComment(account, { id: c.from?.id, username })) continue;
        if (!c.from?.id) {
          if (!answered.has(c.id)) unknown++;
          continue;
        }
        add(c.from.id, username, { commentId: c.id, text: c.text ?? "", mediaId, at: new Date(c.timestamp) }, answered.get(c.id) ?? false);
      }
      after = res.paging?.cursors?.after;
      if (!res.paging?.next || !after) break;
    }
  }

  const windows = new Map(tapped.map((t) => [t.igsid, t]));
  const has = (channel: string) =>
    new Set(earlier.filter((e) => e.channel === channel && !["FAILED", "EXPIRED"].includes(e.state)).map((e) => e.igsid));
  const [dmDone, publicDone] = [has("DM"), has("PUBLIC")];

  const window: Target[] = [];
  const reply: Target[] = [];
  const unreachable: Target[] = [];
  let already = 0;
  for (const p of people.values()) {
    const open = windows.get(p.igsid);
    if (dmDone.has(p.igsid)) already++;
    else if (open) {
      window.push({ ...p, comment: p.latest, dmUserId: open.dmUserId ?? p.igsid, expiresAt: new Date(open.lastUserMessageAt!.getTime() + MESSAGE_WINDOW) });
    } else if (p.unanswered) {
      reply.push({ ...p, comment: p.unanswered, expiresAt: new Date(p.unanswered.at.getTime() + PRIVATE_REPLY_WINDOW) });
    } else unreachable.push({ ...p, comment: p.latest, expiresAt: new Date(now + PUBLIC_REPLY_FOR) });
  }
  return { window, reply, unreachable, publicTargets: unreachable.filter((t) => !publicDone.has(t.igsid)), already, unknown, people: people.size };
}

/** Who would get what, without queueing anything. Null if the automation can't be used for this. */
export async function previewDirectSend(account: Account, automationId: string, url: string) {
  const p = await plan(account, automationId, url);
  return (
    p && {
      people: p.people,
      window: p.window.length,
      reply: p.reply.length,
      unreachable: p.unreachable.length,
      publicTargets: p.publicTargets.length,
      already: p.already,
      unknown: p.unknown,
      firstExpiry: p.window.length ? new Date(Math.min(...p.window.map((t) => t.expiresAt.getTime()))).toISOString() : null,
    }
  );
}

/** Queues everyone reachable (and, with publicReplies, a public reply for the rest). Safe to repeat. */
export async function startDirectSend(account: Account, automationId: string, input: DirectSendInput) {
  const p = await plan(account, automationId, input.url);
  if (!p) return null;

  const row = (channel: "DM" | "PUBLIC", text: string) => (t: Target): Prisma.DirectSendCreateManyInput => ({
    accountId: account.id,
    automationId,
    channel,
    igsid: t.igsid,
    username: t.username,
    dmUserId: t.dmUserId,
    commentId: t.comment.commentId,
    commentText: t.comment.text.slice(0, 1000),
    commentedAt: t.comment.at,
    mediaId: t.comment.mediaId,
    text,
    url: input.url,
    buttonLabel: input.buttonLabel,
    expiresAt: t.expiresAt,
  });
  const dms = [...p.window, ...p.reply].map(row("DM", input.message));
  const publicReplies = input.publicReplies.length
    ? p.publicTargets.map((t) => row("PUBLIC", pickRandom(input.publicReplies)!)(t))
    : [];

  // The automation's own opening DM must not use up the one private reply these comments allow.
  // Done first: if this is interrupted, starting again still finds these people.
  const held = { state: { in: NOT_SENT }, privateRepliedAt: null };
  const comments = p.reply.map((t) => t.comment.commentId);
  for (let i = 0; i < comments.length; i += CHUNK) {
    await db.run.updateMany({ where: { commentId: { in: comments.slice(i, i + CHUNK) }, ...held }, data: { state: "DIRECT", error: null } });
  }

  // Earlier attempts that never arrived make room for the new one.
  await db.directSend.deleteMany({ where: { automationId, url: input.url, state: { in: ["FAILED", "EXPIRED"] } } });
  const rows = [...dms, ...publicReplies];
  for (let i = 0; i < rows.length; i += CHUNK) await db.directSend.createMany({ data: rows.slice(i, i + CHUNK) });
  return { dms: dms.length, publicReplies: publicReplies.length };
}

/** Progress of everything sent this way from one automation, e.g. { DM: { SENT: 12, QUEUED: 3 }, PUBLIC: {} }. */
export async function directSendStatus(accountId: string, automationId: string) {
  const groups = await db.directSend.groupBy({ by: ["channel", "state"], where: { accountId, automationId }, _count: true });
  const status: Record<"DM" | "PUBLIC", Record<string, number>> = { DM: {}, PUBLIC: {} };
  for (const g of groups) status[g.channel as "DM" | "PUBLIC"][g.state] = g._count;
  const problem = await db.directSend.findFirst({
    where: { accountId, automationId, error: { not: null } },
    orderBy: { updatedAt: "desc" },
    select: { error: true },
  });
  return { ...status, lastError: problem?.error ?? null };
}
