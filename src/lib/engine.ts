/**
 * Webhook processing: comment -> public reply + private reply (opener)
 * -> user taps -> follow check -> link DM.
 *
 * Meta rules that shape this flow:
 *  - A comment allows exactly ONE private reply (recipient.comment_id), within 7 days.
 *  - Further DMs are only allowed within 24h after the user messages us.
 *  - is_user_follow_business is only readable after the user has messaged us.
 * So the opener carries a quick-reply button; the tap is the user's message,
 * which opens the 24h window and grants the consent needed for the follow check.
 *
 * Account safety:
 *  - Comment-triggered sends (the only ones we start) go through a paced queue
 *    with hourly caps per account and a minimum gap between sends (see limits).
 *  - Rate-limit errors back off instead of retrying immediately.
 *  - A revoked token pauses the account until its owner logs in again.
 *  - Everything after the opener is a direct answer to the user's own tap.
 */
import { randomUUID } from "node:crypto";
import type { Account, Automation, DirectSend, Run } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { db, isDbUnavailable } from "./db";
import { limits } from "./env";
import { allowedClaimsInclude, isAllowedAccount } from "./allowlist";
import { clickUrl, tapPayload, validRunSig } from "./links";
import { PRIVATE_REPLY_WINDOW, isOwnComment } from "./direct-send";
import { parseAutomation, type ParsedAutomation } from "./automation-schema";
import { labelKey, payload, pickRandom, selectAutomation } from "./matching";
import {
  GraphError,
  getFollowStatus,
  listComments,
  listMedia,
  replyToComment,
  sendMessage,
  tokenFor,
  type Button,
  type OutgoingMessage,
  type Recipient,
} from "./instagram";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CARD_TITLE_MAX = 80;
/** Taps arriving this soon after the previous step are treated as double taps. */
const DEBOUNCE_MS = 4000;
const MAX_TRANSIENT_RETRIES = 5;

type CommentValue = {
  id: string;
  text?: string;
  parent_id?: string;
  from?: { id: string; username?: string };
  media?: { id: string; media_product_type?: string };
};

type MessagingEvent = {
  sender: { id: string };
  recipient: { id: string };
  timestamp: number;
  message?: { mid: string; text?: string; is_echo?: boolean; quick_reply?: { payload: string } };
  postback?: { mid: string; title?: string; payload?: string };
};

export type WebhookBody = {
  object: string;
  entry?: { id: string; time: number; changes?: { field: string; value: unknown }[]; messaging?: MessagingEvent[] }[];
};

/**
 * One line per step in the server log, so a comment or tap that goes nowhere can be traced.
 * Shapes and outcomes only: never usernames, IDs or message text.
 */
const trace = (message: string) => console.log(`[autodm] ${message}`);

const isMessagingEvent = (v: unknown): v is MessagingEvent =>
  typeof v === "object" && v !== null && "sender" in v && ("message" in v || "postback" in v);

/**
 * Saves what must not be lost (new comments) and returns the slower rest (answering taps) to run
 * after Meta has its answer. Throws if the database is unavailable: the webhook then reports an
 * error and Meta delivers the event again, which is safe because each comment is queued only once.
 */
export async function receiveWebhook(body: WebhookBody): Promise<() => Promise<void>> {
  const taps: (() => Promise<void>)[] = [];
  const answerTaps = async () => {
    for (const tap of taps) await safely(tap, "messaging");
  };
  if (body.object !== "instagram") {
    trace(`webhook ignored: object is ${String(body.object)}`);
    return answerTaps;
  }
  for (const entry of body.entry ?? []) {
    const shape = Object.keys(entry)
      .filter((k) => k !== "id" && k !== "time")
      .map((k) => (k === "changes" ? `changes(${(entry.changes ?? []).map((c) => c.field).join(",")})` : k))
      .join("+");
    const account = await db.account.findUnique({ where: { igUserId: String(entry.id) }, include: allowedClaimsInclude() });
    if (!account) {
      trace(`webhook [${shape}] ignored: no connected account has this entry ID`);
      continue;
    }
    if (!(await isAllowedAccount(account))) {
      trace(`webhook [${shape}] ignored: account is not in ALLOWED_IG_USERNAMES`);
      continue;
    }

    // Messages normally arrive under "messaging"; some app setups deliver them as a change instead.
    const events = [...(entry.messaging ?? [])];
    for (const change of entry.changes ?? []) {
      if (change.field === "comments") await saveComment(account, change.value as CommentValue);
      else if (isMessagingEvent(change.value)) events.push(change.value);
      else trace(`webhook change "${change.field}" ignored`);
    }
    if (events.length && account.status !== "ACTIVE") {
      trace(`${events.length} message event(s) ignored: account status is ${account.status}`);
      continue;
    }
    for (const event of events) taps.push(() => handleMessaging(account, event));
  }
  return answerTaps;
}

/** Both steps in one go. */
export async function handleWebhook(body: WebhookBody) {
  await (await receiveWebhook(body))();
}

async function safely(fn: () => Promise<void>, label: string) {
  try {
    await fn();
  } catch (err) {
    console.error(`[autodm] ${label} handler failed`, err);
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);
/** Error text for the server log, with Instagram IDs masked. */
const forLog = (text: string) => text.replace(/\d{9,}/g, "<id>");
const isUniqueViolation = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (min: number, max: number) => min + Math.floor(Math.random() * (max - min));

async function markReconnect(accountId: string) {
  await db.account.update({ where: { id: accountId }, data: { status: "RECONNECT" } });
}

// ---------------------------------------------------------------- comments

/** Matches the comment to an automation and queues it. Sending happens in processQueue. */
async function saveComment(account: Account, value: CommentValue) {
  try {
    await queueComment(account, value);
  } catch (err) {
    // Worth another delivery by Meta; anything else would fail the same way every time.
    if (isDbUnavailable(err)) throw err;
    console.error("[autodm] comment handler failed", err);
  }
}

/** The automation's chosen delay plus a little randomness, so replies don't land on the exact same second. */
function replyDelayMs(automation: { replyDelaySeconds: number }) {
  const base = Math.max(0, automation.replyDelaySeconds) * 1000;
  const total = base + jitter(1000, 1000 + Math.max(2000, base * 0.2));
  // Stay inside the time the Vercel webhook keeps sending for (see DRAIN_MS).
  return Math.min(total, Math.max(base, 245_000));
}

/**
 * Runs that count as "this person already went through the automation". Failed and expired ones
 * don't, nor do those dropped before their DM was sent because the automation was paused.
 */
const wentThrough = {
  OR: [{ state: { notIn: ["FAILED", "EXPIRED", "ABANDONED"] } }, { state: "ABANDONED", privateRepliedAt: { not: null } }],
} satisfies Prisma.RunWhereInput;

type NewRun = { commentId: string; text: string; mediaId: string; igsid: string; username?: string };

/** The queued Run row for one comment. `commentedAt` backdates it so the 7-day reply window counts from the comment. */
function queuedRun(accountId: string, automationId: string, c: NewRun, delayMs: number, commentedAt?: Date) {
  return {
    accountId,
    automationId,
    commentId: c.commentId,
    commentText: c.text.slice(0, 1000),
    mediaId: c.mediaId,
    igsid: c.igsid,
    username: c.username,
    state: "QUEUED",
    nextAttemptAt: new Date(Date.now() + delayMs),
    ...(commentedAt ? { createdAt: commentedAt } : {}),
  };
}

/** Returns true if a new run was queued. */
async function queueComment(account: Account, value: CommentValue): Promise<boolean> {
  const igsid = value?.from?.id;
  const mediaId = value?.media?.id;
  const text = value?.text ?? "";
  // Ignore our own comments/replies (including the public replies we post).
  if (!value?.id || !igsid || !mediaId || isOwnComment(account, value.from)) return false;
  // Replies inside a comment thread are people talking to each other (or answering our public reply).
  if (value.parent_id && value.parent_id !== mediaId) return false;

  const rows = (await db.automation.findMany({ where: { accountId: account.id, active: true } })).map(parseAutomation);
  const automation = selectAutomation(rows, mediaId, text);
  if (!automation) return false;

  if (automation.oncePerUser) {
    const previous = await db.run.findFirst({
      where: { automationId: automation.id, igsid, ...wentThrough },
      select: { id: true },
    });
    if (previous) return false;
  }

  try {
    await db.run.create({
      // A short human-like delay instead of replying in the same second.
      data: queuedRun(account.id, automation.id, { commentId: value.id, text, mediaId, igsid, username: value.from?.username }, replyDelayMs(automation)),
    });
    return true;
  } catch (err) {
    // The unique commentId makes Meta's webhook retries no-ops.
    if (!isUniqueViolation(err)) throw err;
    return false;
  }
}

// ---------------------------------------------------------------- existing comments

const CATCH_UP_MEDIA_LIMIT = 10; // "all posts" automations: the latest 10 posts/reels
const CATCH_UP_PAGES_PER_MEDIA = 4; // up to 200 comments per post

/**
 * Queues the comments that were already on the automation's posts before it existed.
 * Only comments still inside Instagram's 7-day private-reply window can get the DM;
 * older matching ones are counted in tooOld. Replies are spaced out, not sent in a burst.
 */
export async function queueExistingComments(account: Account, automationId: string) {
  // found/own/noCommenter/notMatching explain on the dashboard why comments weren't queued.
  const result = { queued: 0, tooOld: 0, skipped: 0, found: 0, own: 0, noCommenter: 0, notMatching: 0, posts: 0 };
  const automations = (await db.automation.findMany({ where: { accountId: account.id, active: true } })).map(parseAutomation);
  const automation = automations.find((a) => a.id === automationId);
  if (!automation) return result;

  const token = await tokenFor(account);
  const mediaIds =
    automation.mediaScope === "SPECIFIC_MEDIA"
      ? automation.mediaIds
      : (await listMedia(token)).data.slice(0, CATCH_UP_MEDIA_LIMIT).map((m) => m.id);
  // Leave at least an hour of the window to actually send.
  const cutoff = Date.now() - PRIVATE_REPLY_WINDOW + HOUR;
  let delay = replyDelayMs(automation);

  result.posts = mediaIds.length;
  // People queued earlier in this same pass, for "once per person".
  const queuedPeople = new Set<string>();
  for (const mediaId of mediaIds) {
    let after: string | undefined;
    for (let page = 0; page < CATCH_UP_PAGES_PER_MEDIA; page++) {
      const res = await listComments(token, mediaId, after);
      const eligible: { run: NewRun; commentedAt: Date }[] = [];
      for (const c of res.data) {
        result.found++;
        if (isOwnComment(account, { id: c.from?.id, username: c.username ?? c.from?.username })) {
          result.own++;
          continue;
        }
        if (!c.from?.id) {
          result.noCommenter++;
          continue;
        }
        if (selectAutomation(automations, mediaId, c.text ?? "")?.id !== automationId) {
          result.notMatching++;
          continue;
        }
        const commentedAt = new Date(c.timestamp);
        if (!(commentedAt.getTime() >= cutoff)) {
          result.tooOld++;
          continue;
        }
        eligible.push({
          run: { commentId: c.id, text: c.text ?? "", mediaId, igsid: c.from.id, username: c.from.username ?? c.username },
          commentedAt,
        });
      }

      // One round of lookups and one insert per page of comments, however many there are.
      if (eligible.length) {
        const [handled, previous] = await Promise.all([
          db.run.findMany({ where: { commentId: { in: eligible.map((e) => e.run.commentId) } }, select: { commentId: true } }),
          automation.oncePerUser
            ? db.run.findMany({
                where: { automationId, igsid: { in: eligible.map((e) => e.run.igsid) }, ...wentThrough },
                select: { igsid: true },
              })
            : [],
        ]);
        const handledComments = new Set(handled.map((r) => r.commentId));
        for (const r of previous) queuedPeople.add(r.igsid);

        const rows = [];
        for (const { run, commentedAt } of eligible) {
          // Already handled, or this person already went through the automation.
          if (handledComments.has(run.commentId) || (automation.oncePerUser && queuedPeople.has(run.igsid))) continue;
          handledComments.add(run.commentId);
          queuedPeople.add(run.igsid);
          rows.push(queuedRun(account.id, automationId, run, delay, commentedAt));
          delay += jitter(4000, 8000);
        }

        let created = rows.length;
        try {
          if (rows.length) await db.run.createMany({ data: rows });
        } catch (err) {
          // A webhook queued one of these comments in the meantime: insert the rest one at a time.
          if (!isUniqueViolation(err)) throw err;
          created = 0;
          for (const row of rows) {
            try {
              await db.run.create({ data: row });
              created++;
            } catch (e) {
              if (!isUniqueViolation(e)) throw e;
            }
          }
        }
        result.queued += created;
        result.skipped += eligible.length - created;
      }
      after = res.paging?.cursors?.after;
      if (!res.paging?.next || !after) break;
    }
  }
  console.log("[autodm] existing comments", JSON.stringify(result));
  return result;
}

// ---------------------------------------------------------------- queue

/** A server's turn to send for an account. Renewed before every send; only runs out if the server dies. */
const LEASE_MS = 2 * MINUTE;
const leaseOwner = randomUUID();
/** Accounts this process is sending for right now. */
const sending = new Set<string>();
let lastCleanup = 0;
const lastSendAt = new Map<string, number>();

/**
 * Sends due queued runs. Called on an interval by the worker; safe to call concurrently.
 * No send is started after `deadline`: serverless hosts kill the function soon after it.
 */
export async function processQueue(deadline = Infinity) {
  const now = Date.now();
  await db.run.updateMany({
    where: { state: "QUEUED", createdAt: { lt: new Date(now - PRIVATE_REPLY_WINDOW) } },
    data: { state: "EXPIRED", error: "Could not send within Instagram's 7-day reply window" },
  });
  // Recover runs left mid-send by a crash or restart.
  await db.run.updateMany({
    where: { state: "SENDING", updatedAt: { lt: new Date(now - 5 * MINUTE) } },
    data: { state: "QUEUED" },
  });
  await db.directSend.updateMany({
    where: { state: "SENDING", updatedAt: { lt: new Date(now - 5 * MINUTE) } },
    data: { state: "QUEUED" },
  });
  if (now - lastCleanup > HOUR) {
    lastCleanup = now;
    await db.processedEvent.deleteMany({ where: { createdAt: { lt: new Date(now - 7 * DAY) } } });
  }

  // Each account has its own queue, so a backlog on one never holds up another.
  const due = { state: "QUEUED", nextAttemptAt: { lte: new Date() } };
  const [runs, directSends] = await Promise.all([
    db.run.groupBy({ by: ["accountId"], where: due }),
    db.directSend.groupBy({ by: ["accountId"], where: due }),
  ]);
  const accounts = new Set([...runs, ...directSends].map((r) => r.accountId));
  await Promise.all([...accounts].map((accountId) => safely(() => sendForAccount(accountId, deadline), "queue")));
}

/** Takes (or renews) this server's turn to send for the account. False if another server has it. */
async function takeLease(accountId: string) {
  const { count } = await db.account.updateMany({
    where: { id: accountId, OR: [{ sendLeaseOwner: leaseOwner }, { sendLeaseUntil: null }, { sendLeaseUntil: { lt: new Date() } }] },
    data: { sendLeaseOwner: leaseOwner, sendLeaseUntil: new Date(Date.now() + LEASE_MS) },
  });
  return count > 0;
}

/**
 * Sends one batch of an account's due runs. Only one server at a time does this per account: on Vercel
 * many run at once, and together they would ignore the minimum gap and overshoot the hourly cap.
 */
async function sendForAccount(accountId: string, deadline: number) {
  if (sending.has(accountId)) return;
  sending.add(accountId);
  try {
    if (!(await takeLease(accountId))) return;
    try {
      const due = await db.run.findMany({
        where: { accountId, state: "QUEUED", nextAttemptAt: { lte: new Date() } },
        orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }],
        take: 25,
        include: { account: true, automation: true },
      });
      for (const run of due) {
        if (Date.now() >= deadline || !(await takeLease(accountId))) return;
        let goOn = true;
        await safely(async () => void (goOn = await sendQueuedRun(run)), "queue");
        if (!goOn) return;
      }
      await sendDirectBatch(accountId, deadline);
    } finally {
      await db.account.updateMany({ where: { id: accountId, sendLeaseOwner: leaseOwner }, data: { sendLeaseOwner: null, sendLeaseUntil: null } });
    }
  } finally {
    sending.delete(accountId);
  }
}

/** Makes everything the account has due wait until `until`, with the reason shown on the dashboard. */
async function holdAccount(accountId: string, until: Date, error: string) {
  await db.run.updateMany({ where: { accountId, state: "QUEUED", nextAttemptAt: { lt: until } }, data: { nextAttemptAt: until, error } });
}

/** When the hourly DM cap next allows a send; null if it does now. */
async function capFreeAt(accountId: string): Promise<Date | null> {
  const cap = limits.dmsPerHour;
  if ((await sentInLastHour(accountId, "privateRepliedAt")) < cap) return null;
  // The send that has to drop out of the last hour to make room: the cap-th newest one.
  const since = new Date(Date.now() - HOUR);
  const [runs, directSends] = await Promise.all([
    db.run.findMany({ where: { accountId, privateRepliedAt: { gt: since } }, orderBy: { privateRepliedAt: "desc" }, take: cap, select: { privateRepliedAt: true } }),
    db.directSend.findMany({ where: { accountId, channel: "DM", sentAt: { gt: since } }, orderBy: { sentAt: "desc" }, take: cap, select: { sentAt: true } }),
  ]);
  const times = [...runs.map((r) => r.privateRepliedAt!.getTime()), ...directSends.map((d) => d.sentAt!.getTime())].sort((a, b) => b - a);
  // At least a minute, so a long queue isn't rewritten for every single slot that frees up.
  return new Date(Math.max((times[cap - 1] ?? 0) + HOUR, Date.now() + MINUTE));
}

/** Ends a send attempt. Does nothing if the person's tap has moved the run on in the meantime (see continueRun). */
async function finishSending(runId: string, data: Prisma.RunUpdateManyMutationInput) {
  await db.run.updateMany({ where: { id: runId, state: "SENDING" }, data });
}

async function requeue(runId: string, delayMs: number, data: Prisma.RunUpdateManyMutationInput = {}) {
  await finishSending(runId, { ...data, state: "QUEUED", nextAttemptAt: new Date(Date.now() + delayMs) });
}

/**
 * "Once per person" is checked when a comment is queued, but two comments arriving together can
 * both pass. By sending time both rows exist: the earlier one wins, unless the later was already sent.
 */
async function isDuplicate(run: Run) {
  const others = await db.run.findMany({
    where: { automationId: run.automationId, igsid: run.igsid, id: { not: run.id }, ...wentThrough },
    select: { id: true, state: true, createdAt: true },
  });
  return others.some((o) => {
    if (!["QUEUED", "SENDING"].includes(o.state)) return true;
    const diff = o.createdAt.getTime() - run.createdAt.getTime();
    return diff < 0 || (diff === 0 && o.id < run.id);
  });
}

async function sentInLastHour(accountId: string, field: "privateRepliedAt" | "publicRepliedAt") {
  const since = new Date(Date.now() - HOUR);
  const [runs, directSends] = await Promise.all([
    db.run.count({ where: { accountId, [field]: { gt: since } } }),
    db.directSend.count({ where: { accountId, channel: field === "privateRepliedAt" ? "DM" : "PUBLIC", sentAt: { gt: since } } }),
  ]);
  return runs + directSends;
}

/** Returns false if nothing more can be sent for this account right now. */
async function sendQueuedRun(run: Run & { account: Account; automation: Automation }): Promise<boolean> {
  // Claim it so no other worker sends the same run.
  const claimed = await db.run.updateMany({ where: { id: run.id, state: "QUEUED" }, data: { state: "SENDING" } });
  if (claimed.count === 0) return true;

  const { account } = run;
  const automation = parseAutomation(run.automation);

  if (!automation.active) {
    await finishSending(run.id, { state: "ABANDONED", error: "Automation was paused before sending" });
    return true;
  }
  if (automation.oncePerUser && (await isDuplicate(run))) {
    await db.run.deleteMany({ where: { id: run.id, state: "SENDING" } });
    trace("queued comment dropped: this person already has a run (once per person)");
    return true;
  }
  /** Puts this run back and holds the rest of the account's queue with it. */
  const pause = async (until: Date, error: string, data: Prisma.RunUpdateManyMutationInput = {}) => {
    await finishSending(run.id, { ...data, state: "QUEUED", nextAttemptAt: until, error });
    await holdAccount(account.id, until, error);
    trace(`sending paused for ${Math.ceil((until.getTime() - Date.now()) / MINUTE)} min: ${error}`);
    return false;
  };
  const inMinutes = (n: number) => new Date(Date.now() + n * MINUTE);

  if (account.status !== "ACTIVE") return pause(inMinutes(10), "Instagram account needs to be reconnected");
  const freeAt = await capFreeAt(account.id);
  if (freeAt) return pause(freeAt, "Waiting: hourly DM limit reached");

  const wait = (lastSendAt.get(account.id) ?? 0) + limits.minGapMs - Date.now();
  if (wait > 0) await sleep(wait);
  lastSendAt.set(account.id, Date.now());

  try {
    const token = await tokenFor(account);
    // Public reply first, then the DM. If the DM is refused, the pause below stops further replies too.
    await sendPublicReply(token, run, automation);
    const dmUserId = await sendOpener(token, run, automation);
    await finishSending(run.id, { state: "PRIVATE_REPLIED", privateRepliedAt: new Date(), error: null, ...(dmUserId ? { dmUserId } : {}) });
  } catch (err) {
    const attempts = run.sendAttempts + 1;
    if (err instanceof GraphError && err.isAuth) {
      await markReconnect(account.id);
      return pause(inMinutes(10), "Instagram account needs to be reconnected");
    }
    if (err instanceof GraphError && err.isRateLimit) {
      // The limit is on the account, so the next comment would be refused too.
      return pause(inMinutes(Math.min(attempts, 8) * 15), "Instagram rate limit, retrying later", { sendAttempts: attempts });
    }
    trace(`opening DM failed (attempt ${attempts}): ${forLog(errorText(err))}`);
    if ((!(err instanceof GraphError) || err.isTransient) && attempts < MAX_TRANSIENT_RETRIES) {
      await requeue(run.id, 2 ** attempts * MINUTE, { sendAttempts: attempts, error: errorText(err) });
    } else {
      await finishSending(run.id, { state: "FAILED", sendAttempts: attempts, error: errorText(err) });
    }
  }
  return true;
}

// ---------------------------------------------------------------- link sent by hand to everyone (see direct-send.ts)

/** One batch of the account's direct sends, under the same lease, gap and hourly caps as the automation's own. */
async function sendDirectBatch(accountId: string, deadline: number) {
  for (const channel of ["DM", "PUBLIC"] as const) {
    const due = await db.directSend.findMany({
      where: { accountId, channel, state: "QUEUED", nextAttemptAt: { lte: new Date() } },
      orderBy: [{ expiresAt: "asc" }, { id: "asc" }], // whoever can't be messaged soon goes first
      take: channel === "DM" ? 25 : 5,
      include: { account: true },
    });
    for (const item of due) {
      if (Date.now() >= deadline || !(await takeLease(accountId))) return;
      let goOn = false; // an unexpected error ends the batch; the item is picked up again later
      await safely(async () => void (goOn = await sendDirect(item)), "direct send");
      if (!goOn) break;
    }
  }
}

/** Returns false if nothing more can be sent on this channel right now. */
async function sendDirect(item: DirectSend & { account: Account }): Promise<boolean> {
  const { account } = item;
  const claimed = await db.directSend.updateMany({ where: { id: item.id, state: "QUEUED" }, data: { state: "SENDING" } });
  if (claimed.count === 0) return true;

  const privateReply = item.channel === "DM" && !item.dmUserId;
  const finish = (data: Prisma.DirectSendUpdateInput) => db.directSend.update({ where: { id: item.id }, data });
  /** Ends it without a DM; the comment's run shows why. */
  const giveUp = async (state: "EXPIRED" | "FAILED", error: string, attempts = item.attempts) => {
    await finish({ state, error, attempts });
    if (privateReply) await db.run.updateMany({ where: { commentId: item.commentId, state: "DIRECT" }, data: { state, error } });
    return true;
  };
  const pause = async (until: Date, error: string, attempts = item.attempts) => {
    await finish({ state: "QUEUED", nextAttemptAt: until, error, attempts });
    await db.directSend.updateMany({
      where: { accountId: account.id, channel: item.channel, state: "QUEUED", nextAttemptAt: { lt: until } },
      data: { nextAttemptAt: until, error },
    });
    return false;
  };
  const inMinutes = (n: number) => new Date(Date.now() + n * MINUTE);

  if (item.expiresAt.getTime() <= Date.now()) return giveUp("EXPIRED", "Instagram's window for messaging this person closed before the send");
  if (account.status !== "ACTIVE") return pause(inMinutes(10), "Instagram account needs to be reconnected");
  if (item.channel === "DM") {
    const freeAt = await capFreeAt(account.id);
    if (freeAt) return pause(freeAt, "Waiting: hourly DM limit reached");
  } else if ((await sentInLastHour(account.id, "publicRepliedAt")) >= limits.publicRepliesPerHour) {
    return pause(inMinutes(5), "Waiting: hourly public reply limit reached");
  }
  // The automation may have used up this comment's only DM in the meantime.
  if (privateReply && (await db.run.count({ where: { commentId: item.commentId, privateRepliedAt: { not: null } } }))) {
    await finish({ state: "SKIPPED", error: "The automation already sent the DM for this comment" });
    return true;
  }

  const wait = (lastSendAt.get(account.id) ?? 0) + limits.minGapMs - Date.now();
  if (wait > 0) await sleep(wait);
  lastSendAt.set(account.id, Date.now());

  let recipientId: string | undefined;
  try {
    const token = await tokenFor(account);
    if (item.channel === "PUBLIC") await replyToComment(token, item.commentId, item.text);
    else recipientId = await sendLinkDm(token, item.dmUserId ? { id: item.dmUserId } : { comment_id: item.commentId }, item);
  } catch (err) {
    const attempts = item.attempts + 1;
    if (err instanceof GraphError && err.isAuth) {
      await markReconnect(account.id);
      return pause(inMinutes(10), "Instagram account needs to be reconnected");
    }
    if (err instanceof GraphError && err.isRateLimit) return pause(inMinutes(Math.min(attempts, 8) * 15), "Instagram rate limit, retrying later", attempts);
    trace(`direct ${item.channel} failed (attempt ${attempts}): ${forLog(errorText(err))}`);
    if ((!(err instanceof GraphError) || err.isTransient) && attempts < MAX_TRANSIENT_RETRIES) {
      await finish({ state: "QUEUED", nextAttemptAt: inMinutes(2 ** attempts), attempts, error: errorText(err) });
      return true;
    }
    return giveUp("FAILED", errorText(err), attempts);
  }

  await finish({ state: "SENT", sentAt: new Date(), error: null });
  if (privateReply) {
    // The comment's run now counts as delivered, so "once per person" and the activity list know about it.
    // privateRepliedAt stays empty: this DM is already counted towards the hourly cap as a direct send.
    const done = { state: "DELIVERED", error: null, ...(recipientId ? { dmUserId: recipientId } : {}) };
    await db.run.upsert({
      where: { commentId: item.commentId },
      update: done,
      create: {
        ...done,
        accountId: account.id,
        automationId: item.automationId,
        commentId: item.commentId,
        commentText: item.commentText,
        mediaId: item.mediaId,
        igsid: item.igsid,
        username: item.username,
        createdAt: item.commentedAt,
      },
    });
  } else if (item.channel === "DM") {
    await db.run.updateMany({
      where: { automationId: item.automationId, igsid: item.igsid, state: { in: ["PRIVATE_REPLIED", "AWAITING_FOLLOW"] } },
      data: { state: "DELIVERED", error: null },
    });
  }
  return true;
}

/** Message with the link as a button; if Instagram refuses that format, the link as plain text. */
async function sendLinkDm(token: string, to: Recipient, { text, url, buttonLabel }: DirectSend) {
  try {
    const buttons: Button[] = [{ type: "web_url", title: buttonLabel, url }];
    const res = await sendMessage(token, to, { attachment: { type: "template", payload: { template_type: "button", text, buttons } } });
    return res.recipient_id;
  } catch (err) {
    if (!(err instanceof GraphError) || err.isAuth || err.isRateLimit || err.isTransient) throw err;
    return (await sendMessage(token, to, { text: `${text}\n\n${url}` })).recipient_id;
  }
}

/** A nice-to-have: failing never blocks the DM, unless the login turns out to be dead (then it throws). */
async function sendPublicReply(token: string, run: Run, automation: ParsedAutomation) {
  if (!automation.publicReplyEnabled || run.publicRepliedAt) return;
  const reply = pickRandom(automation.publicReplies);
  if (!reply || (await sentInLastHour(run.accountId, "publicRepliedAt")) >= limits.publicRepliesPerHour) return;
  try {
    await replyToComment(token, run.commentId, reply);
    await db.run.update({ where: { id: run.id }, data: { publicRepliedAt: new Date() } });
  } catch (err) {
    if (err instanceof GraphError && err.isAuth) throw err;
    console.warn("[autodm] public reply skipped", forLog(errorText(err)));
  }
}

/** Longest text Instagram accepts in a message with attached buttons. */
const BUTTON_TEXT_MAX = 640;
/** Set once Instagram has refused the attached-button opener but accepted a simpler one, so it isn't retried on every comment. */
let attachedButtonRefused = false;
/** Forgets that refusal, so the attached button is tried again (used by the tests). */
export function retryAttachedButton() {
  attachedButtonRefused = false;
}

/**
 * The one allowed private reply (a refused attempt doesn't use it up). Tried in order:
 *  1. the message with the button attached under it, which stays in the chat;
 *  2. the message with a quick-reply chip, which sits above the keyboard and vanishes once used;
 *  3. plain text asking them to type the button's label (see typedButtonLabel).
 * Returns the recipient's ID in DMs as Instagram reports it (see continueRun).
 */
async function sendOpener(token: string, run: Run, automation: ParsedAutomation): Promise<string | undefined> {
  const to: Recipient = { comment_id: run.commentId };
  const text = automation.openingMessage;
  const title = automation.openingButton;
  const tap = tapPayload("GATE", run.id);
  const attempts: { label: string; message: OutgoingMessage }[] = [
    ...(text.length <= BUTTON_TEXT_MAX && !attachedButtonRefused
      ? [{
          label: "attached button",
          message: { attachment: { type: "template" as const, payload: { template_type: "button" as const, text, buttons: [{ type: "postback" as const, title, payload: tap }] } } },
        }]
      : []),
    { label: "quick reply", message: { text, quick_replies: [{ content_type: "text" as const, title, payload: tap }] } },
    { label: "plain text", message: { text: `${text}\n\nReply "${title}" to continue.` } },
  ];

  let refused: string | undefined;
  for (const [i, attempt] of attempts.entries()) {
    try {
      const res = await sendMessage(token, to, attempt.message);
      if (refused === "attached button") attachedButtonRefused = true;
      trace(`opening DM sent with ${attempt.label}${refused ? ` (Instagram refused the ${refused})` : ""}`);
      return res.recipient_id;
    } catch (err) {
      // Only a refusal of this message format is worth a simpler try; anything else fails the same way again.
      const formatRefused = err instanceof GraphError && !err.isAuth && !err.isRateLimit && !err.isTransient;
      if (!formatRefused || i === attempts.length - 1) throw err;
      refused ??= attempt.label;
    }
  }
}

// ---------------------------------------------------------------- DMs

/** Serialises work per conversation so double taps can't send twice. */
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(key, next);
  next.finally(() => locks.get(key) === next && locks.delete(key)).catch(() => {});
  return next;
}

async function handleMessaging(account: Account, event: MessagingEvent) {
  // What kind of event this is, for the log: e.g. "message+quick_reply", "postback", "read".
  const kind =
    [event.message && "message", event.message?.quick_reply && "quick_reply", event.postback && "postback"].filter(Boolean).join("+") ||
    Object.keys(event).filter((k) => !["sender", "recipient", "timestamp"].includes(k)).join("+") ||
    "empty";
  if (event.message?.is_echo) return; // our own outgoing messages, reported back to us
  const igsid = event.sender?.id;
  if (!igsid) return trace(`${kind} ignored: no sender`);
  if (igsid === account.igUserId) return trace(`${kind} ignored: sent by the account itself`);

  const mid = event.message?.mid ?? event.postback?.mid;
  if (!mid) return trace(`${kind} ignored: not a message or button tap`); // reads, reactions, etc.
  if (!(await markProcessed(mid))) return trace(`${kind} ignored: already handled (Meta retry)`);

  const raw = event.message?.quick_reply?.payload ?? event.postback?.payload;
  const tapped = payload.parse(raw);
  trace(`${kind} received: ${tapped ? `button ${tapped.kind}` : raw ? "button with an unknown payload" : "no button payload"}`);
  await withLock(`${account.id}:${igsid}`, () => continueRun(account, igsid, tapped, event.message?.text));
}

/**
 * Runs whose opening DM was sent, so its button may be used. Includes the ones that ran out of
 * follow attempts: once the person does follow, tapping again gets them the link.
 */
const hasOpener = (run: Run) =>
  ["PRIVATE_REPLIED", "AWAITING_FOLLOW", "DELIVERED"].includes(run.state) || (run.state === "ABANDONED" && run.privateRepliedAt !== null);

/** The run a message belongs to: the newest one where this person still has a step to take. */
const waitingRunOf = (accountId: string, igsid: string) =>
  db.run.findFirst({
    where: {
      accountId,
      AND: [
        { OR: [{ igsid }, { dmUserId: igsid }] },
        { OR: [{ state: { in: ["PRIVATE_REPLIED", "AWAITING_FOLLOW"] } }, { state: "ABANDONED", privateRepliedAt: { not: null } }] },
      ],
    },
    orderBy: { createdAt: "desc" },
  });

/**
 * True if the message is just the label of one of the flow's buttons ("Send me the link").
 * Case, punctuation and emoji don't matter, but any other words make it an ordinary message.
 */
function typedButtonLabel(automation: Automation, text: string) {
  const typed = labelKey(text);
  return typed !== "" && [automation.openingButton, automation.followConfirmLabel].some((label) => labelKey(label) === typed);
}

async function continueRun(account: Account, igsid: string, tapped: ReturnType<typeof payload.parse>, text = "") {
  const { runId, sig } = tapped ?? {};
  // A signed tap identifies its run on its own: only we can sign a run ID, and the button only
  // ever exists in the private DM to that commenter. The sender's ID is not compared, because
  // Instagram can report a different ID for the same person in DMs than it did on their comment;
  // requiring them to match would silently drop every tap.
  // Buttons sent before taps were signed carry a bare run ID; that is only trusted from the
  // run's own commenter.
  // Ordinary messages never continue the flow: someone who didn't tap may simply be chatting with
  // the account owner. The one exception is typing a button's label, which the plain-text opener
  // asks for and which covers clients that don't show the button.
  const signed = Boolean(runId && validRunSig(runId, sig));
  let run: Run | null;
  if (signed) run = await db.run.findFirst({ where: { id: runId, accountId: account.id } });
  else {
    if (runId) trace("tap without a valid signature: matched by sender instead");
    run =
      (runId ? await db.run.findFirst({ where: { id: runId, accountId: account.id, OR: [{ igsid }, { dmUserId: igsid }] } }) : null) ??
      (await waitingRunOf(account.id, igsid));
  }
  if (!run) return trace(signed ? "tap ignored: its run no longer exists" : "message ignored: this person has no run waiting for a tap");
  const row = await db.automation.findUnique({ where: { id: run.automationId } });
  if (!row) return trace("tap ignored: its automation was deleted");
  if (!tapped && !typedButtonLabel(row, text)) return trace("message ignored: not a button tap");
  if (!row.active) return trace("tap ignored: its automation is paused");
  // A signed tap proves the opening DM arrived, even if Instagram's confirmation of it got lost
  // and the run is recorded as failed or waiting to be sent again.
  const openerUnrecorded = !hasOpener(run);
  if (openerUnrecorded && !signed) return trace(`tap ignored: run is ${run.state}`);
  if (run.lastUserMessageAt && Date.now() - run.lastUserMessageAt.getTime() < DEBOUNCE_MS) return trace("tap ignored: double tap");
  if (run.igsid !== igsid && run.dmUserId !== igsid) trace("tap matched by run ID; the sender's DM ID differs from the comment's");

  // Compare-and-set claim: on serverless hosts two taps can land on different
  // instances, where the in-process lock doesn't reach. Only one claim wins.
  const claimed = await db.run.updateMany({
    where: { id: run.id, lastUserMessageAt: run.lastUserMessageAt },
    // The sender's ID is kept so a typed button label (no run ID) finds this run too.
    data: {
      lastUserMessageAt: new Date(),
      ...(run.igsid !== igsid ? { dmUserId: igsid } : {}),
      // Also takes the run out of the send queue.
      ...(openerUnrecorded ? { state: "PRIVATE_REPLIED", privateRepliedAt: new Date(), error: null } : {}),
    },
  });
  if (claimed.count === 0) return trace("tap ignored: another request is already handling it");

  trace(`tap accepted: run is ${run.state}, follow gate ${row.askToFollow ? "on" : "off"}`);
  const automation = parseAutomation(row);
  const to: Recipient = { id: igsid };

  try {
    const token = await tokenFor(account);

    // Tapping again after delivery just resends the link.
    if (run.state === "DELIVERED" || !automation.askToFollow) {
      return await deliverLink(token, to, run, automation);
    }

    let follows = false;
    let checkError: string | null = null;
    try {
      follows = (await retrying(() => getFollowStatus(token, igsid))).is_user_follow_business === true;
    } catch (err) {
      if (err instanceof GraphError && (err.isAuth || err.isRateLimit)) throw err;
      checkError = `Follow check failed: ${errorText(err)}`;
    }
    trace(checkError ? `follow check failed (treated as not following): ${forLog(checkError)}` : `follow check: ${follows ? "follows" : "does not follow"}`);
    if (follows) {
      // They were asked to follow at least once and now do: a follower won by this automation.
      if (run.followAttempts > 0 && !run.followGainedAt) {
        await db.run.update({ where: { id: run.id }, data: { followGainedAt: new Date() } });
      }
      return await deliverLink(token, to, run, automation);
    }

    if (run.followAttempts >= automation.followMaxAttempts) {
      if (automation.followOnFail === "SEND_ANYWAY") return await deliverLink(token, to, run, automation);
      await db.run.update({ where: { id: run.id }, data: { state: "ABANDONED", error: checkError } });
      return trace("follow attempts used up: nothing more is sent");
    }

    await sendCard(token, to, automation.followMessage, `Follow @${account.username} to continue`, [
      { type: "web_url", title: automation.followVisitLabel, url: `https://www.instagram.com/${account.username}/` },
      { type: "postback", title: automation.followConfirmLabel, payload: tapPayload("RECHECK", run.id) },
    ]);
    await db.run.update({
      where: { id: run.id },
      data: { state: "AWAITING_FOLLOW", followAttempts: { increment: 1 }, error: checkError },
    });
    trace("follow request sent");
  } catch (err) {
    // Also in the log, not only on the run: a reply that fails after a tap must be findable.
    console.error(`[autodm] reply after tap failed: ${forLog(errorText(err))}`);
    if (err instanceof GraphError && err.isAuth) await markReconnect(account.id);
    const hint = err instanceof GraphError && err.isRateLimit ? "Instagram rate limit; the user can tap again later" : errorText(err);
    await db.run.update({ where: { id: run.id }, data: { error: hint } });
  }
}

/** Answers to a tap aren't queued, so a brief Instagram hiccup is retried on the spot. */
async function retrying<T>(fn: () => Promise<T>): Promise<T> {
  for (const delay of [1000, 3000]) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof GraphError && err.isTransient) || err.isAuth || err.isRateLimit) throw err;
      await sleep(delay);
    }
  }
  return fn();
}

async function deliverLink(token: string, to: Recipient, run: Run, automation: ParsedAutomation) {
  if (automation.linkUrl) {
    await sendCard(token, to, automation.linkMessage, "👇 Tap below", [
      // Goes through /r/<run id>.<signature>, which counts the tap and redirects to the real link.
      { type: "web_url", title: automation.linkButtonLabel || "Open link", url: clickUrl(run.id) },
    ]);
  } else {
    // No link: the final DM is just the message.
    await retrying(() => sendMessage(token, to, { text: automation.linkMessage }));
  }
  await db.run.update({ where: { id: run.id }, data: { state: "DELIVERED", error: null } });
  trace("final DM sent");
}

/**
 * Buttons need a generic-template card, whose title is capped at 80 chars.
 * Short messages become the card title; longer ones go out as text first.
 */
async function sendCard(token: string, to: Recipient, text: string, fallbackTitle: string, buttons: Button[]) {
  let title = text;
  if (text.length > CARD_TITLE_MAX) {
    await retrying(() => sendMessage(token, to, { text }));
    title = fallbackTitle.slice(0, CARD_TITLE_MAX);
  }
  await retrying(() =>
    sendMessage(token, to, {
      attachment: { type: "template", payload: { template_type: "generic", elements: [{ title, buttons }] } },
    }),
  );
}

/** Returns false if this webhook event was already handled. */
async function markProcessed(id: string): Promise<boolean> {
  try {
    await db.processedEvent.create({ data: { id } });
    return true;
  } catch (err) {
    if (isUniqueViolation(err)) return false;
    throw err;
  }
}
