/**
 * End-to-end test of the automation engine against a real (temporary) SQLite DB,
 * with the Instagram API mocked. No Instagram account or network needed.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Prisma } from "@prisma/client";

const dir = mkdtempSync(join(tmpdir(), "autodm-test-"));
process.env.DATABASE_URL = `file:${join(dir, "test.db")}`;
const KEY = "test-key-test-key-test-key-test-key";
process.env.TOKEN_ENCRYPTION_KEY = KEY;
process.env.SESSION_SECRET = "test-session-secret-test-session-secret";
process.env.MIN_SEND_GAP_MS = "1";
process.env.APP_URL = "https://autodm.test";
process.env.ALLOWED_IG_USERNAMES = "@MyBiz, other";
execSync("npx prisma db push --skip-generate", { stdio: "ignore", env: process.env });

// ---- Instagram API mock ----
type Sent = {
  kind: "public_reply" | "dm";
  to?: unknown;
  text?: string;
  buttons?: string[];
  urls?: (string | undefined)[];
  /** What tapping the opener's button sends back, whichever kind of button it is. */
  tapPayload?: string;
  /** "button" (attached under the message), "generic" (card), "quick_reply" or "text". */
  format?: string;
};
let sent: Sent[] = [];
let follows = false;
/** Comments returned by the mocked GET /{media}/comments. */
let existing: { id: string; text: string; timestamp: string; from?: { id: string; username?: string } }[] = [];
/** Make the next N calls to a URL fragment fail with this Graph error. */
let failures: { match: string; times: number; status: number; code: number }[] = [];

globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = String(input);
  const fail = failures.find((f) => url.includes(f.match) && f.times > 0);
  if (fail) {
    fail.times--;
    return new Response(JSON.stringify({ error: { message: `mock error ${fail.code}`, code: fail.code } }), { status: fail.status });
  }
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  if (url.includes("/replies")) sent.push({ kind: "public_reply", text: body.message });
  else if (url.endsWith("/me/messages")) {
    const m = body.message;
    sent.push({
      kind: "dm",
      to: body.recipient,
      text: m.text ?? m.attachment?.payload?.text ?? m.attachment?.payload?.elements?.[0]?.title,
      buttons: (m.attachment?.payload?.buttons ?? m.attachment?.payload?.elements?.[0]?.buttons)?.map((b: { title: string }) => b.title),
      urls: (m.attachment?.payload?.buttons ?? m.attachment?.payload?.elements?.[0]?.buttons)?.map((b: { url?: string }) => b.url),
      tapPayload: m.quick_replies?.[0]?.payload ?? m.attachment?.payload?.buttons?.[0]?.payload,
      format: m.attachment?.payload?.template_type ?? (m.quick_replies ? "quick_reply" : "text"),
    });
  } else if (url.includes("/comments?")) {
    return new Response(JSON.stringify({ data: existing }));
  } else if (url.includes("is_user_follow_business")) {
    return new Response(JSON.stringify({ username: "fan", is_user_follow_business: follows }));
  } else throw new Error(`Unexpected request ${url}`);
  return new Response(JSON.stringify({ id: "ok", message_id: "mid" }));
}) as typeof fetch;

const { db, withDbRetry } = await import("../src/lib/db.ts");
const { encrypt } = await import("../src/lib/crypto.ts");
const { handleWebhook, receiveWebhook, processQueue, queueExistingComments, retryAttachedButton } = await import("../src/lib/engine.ts");
const { previewDirectSend, startDirectSend, directSendStatus } = await import("../src/lib/direct-send.ts");
const { drainQueueFor, shouldDrainHere } = await import("../src/lib/worker.ts");
const { toRow, defaults } = await import("../src/lib/automation-schema.ts");
const { clickUrl, tapPayload } = await import("../src/lib/links.ts");
const { mayLogIn } = await import("../src/lib/allowlist.ts");

let accountId = "";
let automationId = "";

async function makeAutomation(over: Partial<typeof defaults> = {}) {
  const a = await db.automation.create({
    data: { ...toRow({ ...defaults, triggerType: "KEYWORDS", mediaIds: ["REEL1"], linkUrl: "https://my.link", ...over }), accountId },
  });
  automationId = a.id;
  return a;
}

const comment = (id: string, text: string, opts: { media?: string; from?: string } = {}) =>
  handleWebhook({
    object: "instagram",
    entry: [{ id: "BIZ", time: 0, changes: [{ field: "comments", value: { id, text, from: { id: opts.from ?? "FAN", username: "fan" }, media: { id: opts.media ?? "REEL1" } } }] }],
  });

const tap = (mid: string, p: string, from = "FAN", asPostback = false) =>
  handleWebhook({
    object: "instagram",
    entry: [{
      id: "BIZ",
      time: 0,
      messaging: [{
        sender: { id: from },
        recipient: { id: "BIZ" },
        timestamp: 0,
        ...(asPostback ? { postback: { mid, payload: p } } : { message: { mid, text: "tap", quick_reply: { payload: p } } }),
      }],
    }],
  });

/** An ordinary DM: no button payload. */
const say = (mid: string, text: string, from = "FAN") =>
  handleWebhook({
    object: "instagram",
    entry: [{ id: "BIZ", time: 0, messaging: [{ sender: { id: from }, recipient: { id: "BIZ" }, timestamp: 0, message: { mid, text } }] }],
  });

/** Runs the queue as if the jitter delay had passed. */
async function drain() {
  await db.run.updateMany({ where: { state: "QUEUED" }, data: { nextAttemptAt: new Date(0) } });
  await processQueue();
}

/** Skips the double-tap debounce window. */
const age = (runId: string) =>
  db.$executeRaw`UPDATE "Run" SET "updatedAt" = 0, "lastUserMessageAt" = 0 WHERE "id" = ${runId}`;
const run = (commentId: string) => db.run.findUniqueOrThrow({ where: { commentId } });
const take = () => sent.splice(0);

before(async () => {
  const account = await db.account.create({
    data: { igUserId: "BIZ", username: "mybiz", accessToken: encrypt("tok", KEY), tokenExpiresAt: new Date(Date.now() + 50 * 864e5) },
  });
  accountId = account.id;
});

beforeEach(async () => {
  await db.run.deleteMany();
  await db.automation.deleteMany();
  await db.processedEvent.deleteMany();
  await db.account.update({ where: { id: accountId }, data: { status: "ACTIVE" } });
  sent = [];
  follows = false;
  failures = [];
  existing = [];
  retryAttachedButton();
  delete process.env.MAX_DMS_PER_HOUR;
});

after(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

describe("triggers", () => {
  test("ignores non-matching comments, other reels and our own comments", async () => {
    await makeAutomation();
    await comment("C1", "nice reel");
    await comment("C2", "LINK", { media: "OTHER" });
    await comment("C3", "link", { from: "BIZ" });
    await drain();
    assert.equal(await db.run.count(), 0);
    assert.deepEqual(take(), []);
  });

  test("matching comment waits in the queue, then gets public reply + opener with button", async () => {
    await makeAutomation();
    await comment("C1", "Link please!");
    assert.equal((await run("C1")).state, "QUEUED");
    await processQueue(); // jitter delay not passed yet
    assert.deepEqual(take(), []);

    await drain();
    const r = await run("C1");
    assert.equal(r.state, "PRIVATE_REPLIED");
    const out = take();
    assert.equal(out[0].kind, "public_reply");
    assert.deepEqual(out[1].to, { comment_id: "C1" });
    assert.equal(out[1].tapPayload, tapPayload("GATE", r.id));
    assert.equal(out[1].format, "button", "the button is attached under the message");
    assert.deepEqual(out[1].buttons, ["Send me the link"]);
  });

  test("accounts not in ALLOWED_IG_USERNAMES are ignored", async () => {
    const stranger = await db.account.create({
      data: { igUserId: "STRANGER", username: "stranger", accessToken: encrypt("tok", KEY), tokenExpiresAt: new Date(Date.now() + 50 * 864e5) },
    });
    await db.automation.create({
      data: { ...toRow({ ...defaults, triggerType: "KEYWORDS", mediaIds: ["REEL9"], linkUrl: "https://x.link" }), accountId: stranger.id },
    });
    await handleWebhook({
      object: "instagram",
      entry: [{ id: "STRANGER", time: 0, changes: [{ field: "comments", value: { id: "S1", text: "link", from: { id: "FAN" }, media: { id: "REEL9" } } }] }],
    });
    await drain();
    assert.equal(await db.run.count(), 0);
    assert.deepEqual(take(), []);
    await db.account.delete({ where: { id: stranger.id } });
  });

  test("webhook retries and repeat commenters are not messaged twice", async () => {
    await makeAutomation();
    await comment("C1", "link");
    await comment("C1", "link");
    await comment("C2", "link again");
    await drain();
    assert.equal(await db.run.count(), 1);
    assert.equal(take().filter((s) => s.kind === "dm").length, 1);
  });
});

describe("follow gate", () => {
  test("not following -> prompt; double tap ignored; following -> link", async () => {
    await makeAutomation({ askToFollow: true });
    await comment("C1", "link");
    await drain();
    const { id } = await run("C1");
    take();

    await tap("M1", tapPayload("GATE", id));
    assert.equal((await run("C1")).state, "AWAITING_FOLLOW");
    assert.deepEqual(take().at(-1)?.buttons, ["Visit profile", "I'm following ✅"]);

    await tap("M1", tapPayload("GATE", id)); // same webhook delivered again
    await tap("M2", tapPayload("RECHECK", id), "FAN", true); // second tap within debounce window
    assert.deepEqual(take(), []);

    follows = true;
    await age(id);
    await tap("M3", tapPayload("RECHECK", id), "FAN", true);
    const done = await run("C1");
    assert.equal(done.state, "DELIVERED");
    assert.ok(done.followGainedAt, "counts as a follower won by the automation");
    const last = take().at(-1);
    assert.deepEqual(last?.buttons, ["Open link"]);
    // The link button goes through the click tracker.
    assert.deepEqual(last?.urls, [clickUrl(id)]);
    assert.match(clickUrl(id), new RegExp(`^https://autodm\\.test/r/${id}\\.[0-9a-f]{24}$`));
  });

  test("someone already following is not counted as a new follower", async () => {
    await makeAutomation({ askToFollow: true });
    follows = true;
    await comment("C1", "link");
    await drain();
    const { id } = await run("C1");
    await tap("M1", tapPayload("GATE", id));
    const done = await run("C1");
    assert.equal(done.state, "DELIVERED");
    assert.equal(done.followGainedAt, null);
  });

  test("STOP policy gives up after max attempts", async () => {
    await makeAutomation({ askToFollow: true, followMaxAttempts: 2, followOnFail: "STOP" });
    await comment("C1", "link");
    await drain();
    const { id } = await run("C1");
    for (const mid of ["A", "B", "C"]) {
      await age(id);
      await tap(mid, tapPayload("RECHECK", id), "FAN", true);
    }
    const r = await run("C1");
    assert.equal(r.state, "ABANDONED");
    assert.equal(r.followAttempts, 2);
  });

  test("SEND_ANYWAY policy delivers after max attempts", async () => {
    await makeAutomation({ askToFollow: true, followMaxAttempts: 1, followOnFail: "SEND_ANYWAY" });
    await comment("C1", "link");
    await drain();
    const { id } = await run("C1");
    await tap("A", tapPayload("GATE", id));
    await age(id);
    await tap("B", tapPayload("RECHECK", id), "FAN", true);
    assert.equal((await run("C1")).state, "DELIVERED");
    assert.equal((await run("C1")).followGainedAt, null, "sent anyway, never followed");
  });

  test("ordinary messages from someone who hasn't tapped send nothing, and the button still works later", async () => {
    await makeAutomation({ askToFollow: true });
    await comment("C1", "link");
    await drain();
    const { id } = await run("C1");
    take();

    for (const [i, text] of ["hey, how are you?", "yes pls", "can you send me the link to your course?", "👍", ""].entries()) await say(`T${i}`, text);
    assert.deepEqual(take(), []);
    assert.equal((await run("C1")).state, "PRIVATE_REPLIED");

    await tap("M1", tapPayload("GATE", id));
    assert.equal((await run("C1")).state, "AWAITING_FOLLOW");
    take();

    // Same while the follow request is waiting.
    await age(id);
    await say("T9", "what do you sell?");
    assert.deepEqual(take(), []);
    const r = await run("C1");
    assert.equal(r.state, "AWAITING_FOLLOW");
    assert.equal(r.followAttempts, 1, "chatting doesn't use up follow attempts");
  });

  test("typing the button's label works like the button", async () => {
    await makeAutomation();
    await comment("C1", "link");
    await drain();
    await say("T1", '"send me the link"!');
    assert.equal((await run("C1")).state, "DELIVERED");
  });

  test("without a link the final DM is plain text, no button", async () => {
    await makeAutomation({ linkUrl: "", linkMessage: "Here's the prompt: paste it into Claude" });
    await comment("C1", "link");
    await drain();
    const { id } = await run("C1");
    take();
    await tap("A", tapPayload("GATE", id));
    const dms = take().filter((s) => s.kind === "dm");
    assert.equal(dms.length, 1);
    assert.equal(dms[0].text, "Here's the prompt: paste it into Claude");
    assert.equal(dms[0].buttons, undefined);
    assert.equal((await run("C1")).state, "DELIVERED");
  });
});

describe("reply delay", () => {
  test("waits the automation's delay (plus a few seconds) before replying", async () => {
    await makeAutomation({ replyDelaySeconds: 60 });
    const before = Date.now();
    await comment("C1", "link");
    const wait = (await run("C1")).nextAttemptAt.getTime() - before;
    assert.ok(wait >= 60_000 && wait <= 74_000, `waited ${wait} ms`);
    await processQueue(); // not due yet
    assert.deepEqual(take(), []);
  });

  test("the 4-minute maximum stays inside the Vercel sending window", async () => {
    await makeAutomation({ replyDelaySeconds: 240 });
    const before = Date.now();
    await comment("C1", "link");
    const wait = (await run("C1")).nextAttemptAt.getTime() - before;
    assert.ok(wait >= 240_000 && wait <= 251_000, `waited ${wait} ms`);
  });
});

describe("taps when Instagram uses a different ID in DMs than on the comment", () => {
  test("the button tap still continues the run, and so does a typed button label afterwards", async () => {
    await makeAutomation({ askToFollow: true });
    await comment("C1", "link", { from: "COMMENT_ID_OF_FAN" });
    await drain();
    const r = await run("C1");
    take();

    // The tap arrives from the same person under their DM ID.
    await tap("m1", tapPayload("GATE", r.id), "DM_ID_OF_FAN");
    let after = await run("C1");
    assert.equal(after.state, "AWAITING_FOLLOW", "not following yet, so they are asked to follow");
    assert.ok(after.lastUserMessageAt, "the tap is counted");
    assert.equal(after.dmUserId, "DM_ID_OF_FAN");
    const ask = take();
    assert.deepEqual(ask.at(-1)?.to, { id: "DM_ID_OF_FAN" }, "the reply goes to the ID the tap came from");

    // They follow, then type the button's label instead of tapping the button: no run ID in that message.
    follows = true;
    await age(r.id);
    await say("m2", "I’m following", "DM_ID_OF_FAN");
    after = await run("C1");
    assert.equal(after.state, "DELIVERED");
    assert.ok(after.followGainedAt, "counted as a follower gained");
  });

  test("a tap for a run of another account is ignored", async () => {
    await makeAutomation();
    await comment("C1", "link");
    await drain();
    const r = await run("C1");
    take();
    const other = await db.account.create({
      data: { igUserId: "BIZ2", username: "other", accessToken: encrypt("tok", KEY), tokenExpiresAt: new Date(Date.now() + 50 * 864e5) },
    });
    await handleWebhook({
      object: "instagram",
      entry: [{ id: "BIZ2", time: 0, messaging: [{ sender: { id: "FAN" }, recipient: { id: "BIZ2" }, timestamp: 0, message: { mid: "m9", text: "tap", quick_reply: { payload: tapPayload("GATE", r.id) } } }] }],
    });
    await db.account.delete({ where: { id: other.id } });
    assert.equal((await run("C1")).state, "PRIVATE_REPLIED");
    assert.deepEqual(take(), []);
  });
});

describe("signed taps", () => {
  test("a bare run ID (button sent before signing) only counts from the run's own commenter", async () => {
    await makeAutomation();
    await comment("C1", "link");
    await drain();
    const r = await run("C1");
    take();

    await tap("x1", `GATE:${r.id}`, "SOMEONE_ELSE");
    assert.equal((await run("C1")).state, "PRIVATE_REPLIED", "a stranger can't use a run ID they saw");
    assert.deepEqual(take(), []);

    await tap("x2", `GATE:${r.id}`, "FAN");
    assert.equal((await run("C1")).state, "DELIVERED", "the commenter's own old button still works");
  });

  test("a forged signature is not trusted", async () => {
    await makeAutomation();
    await comment("C1", "link");
    await drain();
    const r = await run("C1");
    take();
    await tap("x1", `GATE:${r.id}.${"0".repeat(24)}`, "SOMEONE_ELSE");
    assert.equal((await run("C1")).state, "PRIVATE_REPLIED");
    assert.deepEqual(take(), []);
  });
});

describe("allowlist claims", () => {
  test("the first account with a listed name claims it; a later owner of that name can't log in", async () => {
    await makeAutomation();
    await comment("C1", "link"); // any webhook for the connected account claims its listed name
    assert.equal(await mayLogIn("BIZ", "mybiz"), true);
    assert.equal(await mayLogIn("NEWCOMER", "mybiz"), false, "the name is taken by BIZ");
    assert.equal(await mayLogIn("NEWCOMER", "nobody"), false, "not on the list");
  });

  test("the owner keeps access after renaming, while the old name stays listed", async () => {
    await makeAutomation();
    await comment("C1", "link");
    await db.account.update({ where: { id: accountId }, data: { username: "renamed_biz" } });
    try {
      assert.equal(await mayLogIn("BIZ", "renamed_biz"), true);
      await comment("C2", "link", { from: "FAN2" });
      assert.ok(await db.run.findUnique({ where: { commentId: "C2" } }), "webhooks for the renamed account are still handled");
    } finally {
      await db.account.update({ where: { id: accountId }, data: { username: "mybiz" } });
    }
  });
});

describe("existing comments", () => {
  test("queues recent matching comments once; skips old, own, non-matching and repeat people", async () => {
    await makeAutomation();
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    existing = [
      { id: "E1", text: "LINK pls", timestamp: ago(2 * 3600e3), from: { id: "F1", username: "a" } },
      { id: "E2", text: "link", timestamp: ago(8 * 864e5), from: { id: "F2" } },
      { id: "E3", text: "nice reel", timestamp: ago(3600e3), from: { id: "F3" } },
      { id: "E4", text: "link", timestamp: ago(3600e3), from: { id: "BIZ" } },
      { id: "E5", text: "link again", timestamp: ago(1800e3), from: { id: "F1" } },
    ];
    const account = await db.account.findUniqueOrThrow({ where: { id: accountId } });
    assert.deepEqual(await queueExistingComments(account, automationId), {
      queued: 1, tooOld: 1, skipped: 1, found: 5, own: 1, noCommenter: 0, notMatching: 1, posts: 1,
    });
    // Running it again never messages anyone twice.
    assert.deepEqual(await queueExistingComments(account, automationId), {
      queued: 0, tooOld: 1, skipped: 2, found: 5, own: 1, noCommenter: 0, notMatching: 1, posts: 1,
    });
    await drain();
    const dms = take().filter((s) => s.kind === "dm");
    assert.equal(dms.length, 1);
    assert.deepEqual(dms[0].to, { comment_id: "E1" });
  });

  test("queues a whole page of comments in one go, spaced out, without doubling up on a comment a webhook already queued", async () => {
    await makeAutomation({ oncePerUser: false });
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    await comment("E2", "link", { from: "F2" }); // arrived by webhook before the catch-up ran
    existing = [
      { id: "E1", text: "link", timestamp: ago(3600e3), from: { id: "F1" } },
      { id: "E2", text: "link", timestamp: ago(3000e3), from: { id: "F2" } },
      { id: "E3", text: "link", timestamp: ago(2400e3), from: { id: "F3" } },
      { id: "E4", text: "link too", timestamp: ago(1800e3), from: { id: "F1" } },
    ];
    const account = await db.account.findUniqueOrThrow({ where: { id: accountId } });
    const result = await queueExistingComments(account, automationId);
    assert.equal(result.queued, 3, "E1, E3 and E4 (same person again is fine when once-per-person is off)");
    assert.equal(result.skipped, 1, "E2 was already queued");
    assert.equal(await db.run.count(), 4);

    const queued = await db.run.findMany({ where: { commentId: { in: ["E1", "E3", "E4"] } }, orderBy: { nextAttemptAt: "asc" } });
    assert.deepEqual(queued.map((r) => r.commentId), ["E1", "E3", "E4"]);
    for (let i = 1; i < queued.length; i++) {
      const gap = queued[i].nextAttemptAt.getTime() - queued[i - 1].nextAttemptAt.getTime();
      assert.ok(gap >= 4000, `replies are at least 4 s apart (got ${gap} ms)`);
    }
    // Backdated to the comment, so the 7-day reply window counts from when it was posted.
    assert.ok(Date.now() - queued[0].createdAt.getTime() > 3500e3);
  });
});

describe("account safety", () => {
  test("Instagram rate limit backs off instead of failing", async () => {
    await makeAutomation();
    await comment("C1", "link");
    failures = [{ match: "/me/messages", times: 1, status: 400, code: 4 }];
    await drain();
    const r = await run("C1");
    assert.equal(r.state, "QUEUED");
    assert.ok(r.nextAttemptAt.getTime() > Date.now() + 10 * 60_000, "should wait at least 10 minutes");

    await drain();
    assert.equal((await run("C1")).state, "PRIVATE_REPLIED");
    assert.equal(take().filter((s) => s.kind === "public_reply").length, 1, "public reply is not repeated on retry");
  });

  test("revoked token pauses the account and keeps the comment queued", async () => {
    await makeAutomation();
    await comment("C1", "link");
    failures = [{ match: "/replies", times: 1, status: 400, code: 190 }];
    await drain();
    assert.equal((await db.account.findUniqueOrThrow({ where: { id: accountId } })).status, "RECONNECT");
    assert.equal((await run("C1")).state, "QUEUED");

    await drain(); // still paused: nothing is sent
    assert.equal(take().filter((s) => s.kind === "dm").length, 0);
  });

  test("hourly DM cap holds extra comments in the queue", async () => {
    process.env.MAX_DMS_PER_HOUR = "1";
    await makeAutomation({ oncePerUser: false });
    await comment("C1", "link", { from: "A" });
    await comment("C2", "link", { from: "B" });
    await drain();
    const states = (await db.run.findMany({ orderBy: { commentId: "asc" } })).map((r) => r.state);
    assert.deepEqual(states.sort(), ["PRIVATE_REPLIED", "QUEUED"]);
  });

  test("comments older than Instagram's 7-day window expire unsent", async () => {
    await makeAutomation();
    await comment("C1", "link");
    await db.$executeRaw`UPDATE "Run" SET "createdAt" = ${Date.now() - 7 * 864e5} WHERE "commentId" = 'C1'`;
    await drain();
    assert.equal((await run("C1")).state, "EXPIRED");
    assert.deepEqual(take(), []);
  });

  test("paused automation does not send queued comments", async () => {
    await makeAutomation();
    await comment("C1", "link");
    await db.automation.update({ where: { id: automationId }, data: { active: false } });
    await drain();
    assert.equal((await run("C1")).state, "ABANDONED");
    assert.deepEqual(take(), []);
  });

  test("falls back to plain text if Instagram rejects both kinds of opener button", async () => {
    await makeAutomation();
    await comment("C1", "link");
    failures = [{ match: "/me/messages", times: 2, status: 400, code: 100 }];
    await drain();
    assert.equal((await run("C1")).state, "PRIVATE_REPLIED");
    const dm = take().find((s) => s.kind === "dm");
    assert.match(dm?.text ?? "", /Reply "Send me the link" to continue/);
  });

  test("a message too long for an attached button goes out with a quick reply instead", async () => {
    await makeAutomation({ openingMessage: "x".repeat(700) });
    await comment("C1", "link");
    await drain();
    const r = await run("C1");
    assert.equal(r.state, "PRIVATE_REPLIED");
    const dm = take().find((s) => s.kind === "dm");
    assert.equal(dm?.format, "quick_reply");
    assert.equal(dm?.tapPayload, tapPayload("GATE", r.id));
  });

  test("if Instagram refuses the attached button, the quick reply is used, for later comments too", async () => {
    await makeAutomation({ oncePerUser: false });
    await comment("C1", "link");
    failures = [{ match: "/me/messages", times: 1, status: 400, code: 100 }];
    await drain();
    const first = take().filter((s) => s.kind === "dm");
    assert.deepEqual(first.map((s) => s.format), ["quick_reply"], "the refused attempt sent nothing");
    assert.equal(first[0].tapPayload, tapPayload("GATE", (await run("C1")).id));

    await comment("C2", "link", { from: "FAN2" });
    await drain();
    assert.deepEqual(take().filter((s) => s.kind === "dm").map((s) => s.format), ["quick_reply"], "no wasted attempt on the next comment");
  });

  test("permanent errors are recorded, not retried forever", async () => {
    await makeAutomation({ publicReplyEnabled: false });
    await comment("C1", "link");
    failures = [{ match: "/me/messages", times: 3, status: 400, code: 10 }];
    await drain();
    const r = await run("C1");
    assert.equal(r.state, "FAILED");
    assert.match(r.error ?? "", /mock error 10/);
  });
});

describe("busy queue", () => {
  const people = async (n: number, prefix = "P") => {
    for (let i = 0; i < n; i++) await comment(`${prefix}${i}`, "link", { from: `${prefix}${i}` });
  };

  test("a rate limit on the DM stops public replies and DMs for the rest of the account's queue", async () => {
    await makeAutomation();
    await people(5);
    failures = [{ match: "/me/messages", times: 99, status: 400, code: 613 }];
    await drain();
    assert.deepEqual(take().map((s) => s.kind), ["public_reply"], "only the refused comment got a reply; the others wait");
    assert.equal(99 - failures[0].times, 1, "Instagram is asked once, not once per queued comment");
    assert.equal(await db.run.count({ where: { state: "QUEUED", nextAttemptAt: { gt: new Date(Date.now() + 10 * 60_000) } } }), 5);

    failures = [];
    await drain();
    const out = take();
    assert.equal(out.filter((s) => s.kind === "dm").length, 5, "everyone gets their DM afterwards");
    assert.equal(out.filter((s) => s.kind === "public_reply").length, 4, "the first comment is not replied to twice");
  });

  test("one account's backlog at its hourly cap doesn't hold up another account", async () => {
    process.env.MAX_DMS_PER_HOUR = "1";
    await makeAutomation();
    await people(30);
    const other = await db.account.create({
      data: { igUserId: "BIZ2", username: "other", accessToken: encrypt("tok2", KEY), tokenExpiresAt: new Date(Date.now() + 50 * 864e5) },
    });
    try {
      const a = await db.automation.create({ data: { ...toRow({ ...defaults, triggerType: "ANY_COMMENT", mediaIds: ["REEL2"], linkUrl: "https://my.link" }), accountId: other.id } });
      await db.run.create({ data: { accountId: other.id, automationId: a.id, commentId: "B1", commentText: "hi", mediaId: "REEL2", igsid: "Z", state: "QUEUED" } });
      await db.run.updateMany({ where: { accountId }, data: { nextAttemptAt: new Date(0) } });
      await processQueue();
      assert.equal((await run("B1")).state, "PRIVATE_REPLIED");
      const held = await db.run.findMany({ where: { accountId, state: "QUEUED" } });
      assert.equal(held.length, 29);
      assert.ok(held.every((r) => /hourly DM limit/.test(r.error ?? "")), "the dashboard says why each one is waiting");
    } finally {
      await db.account.delete({ where: { id: other.id } });
    }
  });

  test("only one server sends for an account at a time, and a crashed one's turn runs out", async () => {
    await makeAutomation();
    await people(1);
    await db.account.update({ where: { id: accountId }, data: { sendLeaseOwner: "another server", sendLeaseUntil: new Date(Date.now() + 60_000) } });
    await drain();
    assert.deepEqual(take(), []);
    await db.account.update({ where: { id: accountId }, data: { sendLeaseUntil: new Date(Date.now() - 1) } });
    await drain();
    assert.equal(take().filter((s) => s.kind === "dm").length, 1);
    assert.equal((await db.account.findUniqueOrThrow({ where: { id: accountId } })).sendLeaseUntil, null);
  });

  test("no send is started after the serverless time limit", async () => {
    await makeAutomation();
    await people(2);
    await db.run.updateMany({ data: { nextAttemptAt: new Date(0) } });
    await processQueue(Date.now() - 1);
    assert.deepEqual(take(), []);
    assert.equal(await db.run.count({ where: { state: "QUEUED" } }), 2);
  });

  test("Vercel takes over when a separate worker was expected to send but has stopped", async () => {
    process.env.VERCEL = "1";
    process.env.DISABLE_VERCEL_DRAIN = "1";
    try {
      await makeAutomation();
      await people(1);
      assert.equal(await shouldDrainHere(), false, "fresh comments are the worker's job");
      await db.run.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 5 * 60_000) } });
      assert.equal(await shouldDrainHere(), true);
    } finally {
      delete process.env.VERCEL;
      delete process.env.DISABLE_VERCEL_DRAIN;
    }
  });
});

describe("sending loops on one server", () => {
  const queueDueIn = async (id: string, ms: number) => {
    await comment(id, "link", { from: `FAN_${id}` });
    await db.run.update({ where: { commentId: id }, data: { nextAttemptAt: new Date(Date.now() + ms) } });
  };

  /** Prisma's models are proxies that t.mock can't patch, so replace the method by hand. */
  const patch = (t: { after: (fn: () => void) => void }, method: "groupBy" | "findFirst", around: () => Promise<void>) => {
    const model = db.directSend as unknown as Record<string, (args: unknown) => Promise<unknown>>;
    const original = model[method];
    model[method] = async (args) => {
      await around();
      return original(args);
    };
    t.after(() => void (model[method] = original));
  };

  test("many webhooks at once share one loop", async (t) => {
    await makeAutomation({ publicReplyEnabled: false });
    await queueDueIn("L1", 600);
    let looks = 0;
    patch(t, "groupBy", async () => void looks++);
    await Promise.all(Array.from({ length: 30 }, () => drainQueueFor(3000)));
    assert.equal(take().length, 1);
    assert.ok(looks > 0 && looks <= 8, `looked at the queue ${looks} times`);
  });

  test("a later call takes over what is due after the first loop's time", async () => {
    await makeAutomation({ publicReplyEnabled: false });
    await queueDueIn("L1", 200);
    await queueDueIn("L2", 1200);
    const first = drainQueueFor(700);
    const second = drainQueueFor(4000);
    await first;
    assert.equal(take().length, 1);
    await second;
    assert.equal(take().length, 1);
  });

  test("a comment queued while the loop is stopping is still sent", async (t) => {
    await makeAutomation({ publicReplyEnabled: false });
    let short: Promise<void> | undefined;
    // The loop's last look: it has already seen an empty queue of comments when this one arrives.
    patch(t, "findFirst", async () => {
      if (short) return;
      await queueDueIn("L1", 0);
      short = drainQueueFor(500);
    });
    await drainQueueFor(3000);
    await short;
    assert.equal(take().length, 1);
  });
});

describe("database trouble", () => {
  const busy = () => new Prisma.PrismaClientKnownRequestError("no free connection", { code: "P2024", clientVersion: "test" });

  test("a query that got no connection is repeated; other errors are not", async () => {
    let tries = 0;
    assert.equal(await withDbRetry(async () => { if (++tries < 3) throw busy(); return "ok"; }, [1, 1]), "ok");
    tries = 0;
    await assert.rejects(withDbRetry(async () => { tries++; throw busy(); }, [1, 1]));
    assert.equal(tries, 3);
    tries = 0;
    await assert.rejects(withDbRetry(async () => { tries++; throw new Error("other"); }, [1, 1]));
    assert.equal(tries, 1);
  });

  test("a comment that can't be saved is reported to Meta, and its next delivery is queued once", async () => {
    await makeAutomation();
    const model = db.automation as unknown as Record<string, unknown>;
    const original = model.findMany;
    const body = {
      object: "instagram",
      entry: [{ id: "BIZ", time: 0, changes: [{ field: "comments", value: { id: "D1", text: "link", from: { id: "FAN" }, media: { id: "REEL1" } } }] }],
    };
    model.findMany = async () => { throw busy(); };
    try {
      await assert.rejects(receiveWebhook(body));
    } finally {
      model.findMany = original;
    }
    await receiveWebhook(body);
    await receiveWebhook(body);
    assert.equal(await db.run.count(), 1);
  });

  test("a brief Instagram error while reading existing comments is retried", async () => {
    await makeAutomation();
    existing = [{ id: "D2", text: "link", timestamp: new Date().toISOString(), from: { id: "FAN2" } }];
    failures = [{ match: "/comments?", times: 1, status: 500, code: 2 }];
    const account = await db.account.findUniqueOrThrow({ where: { id: accountId } });
    assert.equal((await queueExistingComments(account, automationId)).queued, 1);
  });
});

describe("comments that must not trigger anything", () => {
  const raw = (value: object) =>
    handleWebhook({ object: "instagram", entry: [{ id: "BIZ", time: 0, changes: [{ field: "comments", value: { media: { id: "REEL1" }, ...value } }] }] });

  test("replies inside a comment thread, and our own comments under another ID", async () => {
    await makeAutomation({ triggerType: "ANY_COMMENT", oncePerUser: false });
    await raw({ id: "R1", text: "thanks!", parent_id: "C0", from: { id: "FAN", username: "fan" } });
    await raw({ id: "R2", text: "Check your DMs", from: { id: "OTHER_ID", username: "MyBiz" } });
    assert.equal(await db.run.count(), 0);
  });

  test("two comments from one person at the same moment get one DM", async () => {
    await makeAutomation();
    await comment("C1", "link");
    // As if a second server had passed the once-per-person check before C1 was saved.
    const { id: _id, ...first } = await run("C1");
    await db.run.create({ data: { ...first, commentId: "C2" } });
    await drain();
    assert.equal(take().filter((s) => s.kind === "dm").length, 1);
    assert.equal(await db.run.count(), 1);
  });
});

describe("people still get their link", () => {
  const start = async (over: Partial<typeof defaults> = {}) => {
    await makeAutomation(over);
    await comment("C1", "link");
    await drain();
    take();
    return (await run("C1")).id;
  };

  test("a brief Instagram error after the tap is retried", async () => {
    const id = await start();
    failures = [{ match: "/me/messages", times: 1, status: 500, code: 2 }];
    await tap("M1", tapPayload("GATE", id));
    assert.equal((await run("C1")).state, "DELIVERED");
    assert.equal(take().length, 1);
  });

  test("the button works even if the confirmation of the opening DM was lost", async () => {
    for (const state of ["FAILED", "QUEUED", "SENDING"]) {
      const id = await start({ askToFollow: true });
      await db.run.update({ where: { id }, data: { state, privateRepliedAt: null } });
      await tap(`M-${state}`, tapPayload("GATE", id));
      assert.equal((await run("C1")).state, "AWAITING_FOLLOW", state);
      take();
      await drain();
      assert.deepEqual(take(), [], "the opening DM is not sent again");
      await db.automation.deleteMany();
    }
  });

  test("following after the attempts ran out still gets the link; tapping without following stays silent", async () => {
    const id = await start({ askToFollow: true, followMaxAttempts: 1, followOnFail: "STOP" });
    for (const mid of ["A", "B"]) {
      await age(id);
      await tap(mid, tapPayload("RECHECK", id));
    }
    assert.equal((await run("C1")).state, "ABANDONED");
    take();
    await age(id);
    await tap("C", tapPayload("RECHECK", id));
    assert.deepEqual(take(), []);
    follows = true;
    await age(id);
    await tap("D", tapPayload("RECHECK", id));
    assert.equal((await run("C1")).state, "DELIVERED");
  });

  test("a comment dropped by a pause doesn't block the person after resuming", async () => {
    await makeAutomation();
    await comment("C1", "link");
    await db.automation.update({ where: { id: automationId }, data: { active: false } });
    await drain();
    await db.automation.update({ where: { id: automationId }, data: { active: true } });
    await comment("C2", "link");
    await drain();
    assert.equal((await run("C2")).state, "PRIVATE_REPLIED");
  });

  test("a paused automation ignores taps, and the same button works after resuming", async () => {
    const id = await start();
    await db.automation.update({ where: { id: automationId }, data: { active: false } });
    await tap("M1", tapPayload("GATE", id));
    assert.deepEqual(take(), []);
    await db.automation.update({ where: { id: automationId }, data: { active: true } });
    await tap("M2", tapPayload("GATE", id));
    assert.equal((await run("C1")).state, "DELIVERED");
  });
});

describe("sending a link by hand to everyone who commented", () => {
  const URL2 = "https://shop.test/kit";
  const input = { url: URL2, message: "Here it is", buttonLabel: "Get it", publicReplies: [] as string[] };
  const account = () => db.account.findUniqueOrThrow({ where: { id: accountId } });
  const listed = (id: string, from: string, daysAgo = 0) => ({ id, text: "link", timestamp: new Date(Date.now() - daysAgo * 864e5).toISOString(), from: { id: from, username: from.toLowerCase() } });

  /** TAPPED tapped (stuck at the follow gate), SILENT only got the opener, WAITING is still queued. */
  async function scene() {
    await makeAutomation({ askToFollow: true });
    await comment("T1", "link", { from: "TAPPED" });
    await comment("S1", "link", { from: "SILENT" });
    await drain();
    await tap("M1", tapPayload("GATE", (await run("T1")).id), "TAPPED");
    await comment("W1", "link", { from: "WAITING" });
    existing = [listed("T1", "TAPPED"), listed("S1", "SILENT"), listed("W1", "WAITING"), listed("N1", "MISSED"), listed("O1", "OLD", 9), listed("B1", "BIZ")];
    take();
  }

  test("preview counts each group and changes nothing", async () => {
    await scene();
    const p = await previewDirectSend(await account(), automationId, URL2);
    assert.deepEqual([p!.people, p!.window, p!.reply, p!.unreachable, p!.already], [5, 1, 2, 2, 0]);
    assert.equal(await db.directSend.count(), 0);
    assert.equal((await run("W1")).state, "QUEUED");
    assert.deepEqual(take(), []);
  });

  test("reachable people get the link once, without the follow gate; repeating sends nothing", async () => {
    await scene();
    assert.deepEqual(await startDirectSend(await account(), automationId, input), { dms: 3, publicReplies: 0 });
    await drain();
    await drain();
    const out = take();
    assert.deepEqual(out.map((o) => JSON.stringify(o.to)).sort(), ['{"comment_id":"N1"}', '{"comment_id":"W1"}', '{"id":"TAPPED"}']);
    assert.ok(out.every((o) => o.kind === "dm" && o.urls?.[0] === URL2 && o.text === "Here it is"));
    for (const id of ["T1", "W1", "N1"]) assert.equal((await run(id)).state, "DELIVERED");
    assert.deepEqual(await startDirectSend(await account(), automationId, input), { dms: 0, publicReplies: 0 });
    await drain();
    assert.deepEqual(take(), []);
  });

  test("a second comment lets someone who never tapped be reached", async () => {
    await scene();
    existing.push(listed("S2", "SILENT"));
    await startDirectSend(await account(), automationId, input);
    await drain();
    assert.ok(take().some((o) => JSON.stringify(o.to) === '{"comment_id":"S2"}'));
  });

  test("someone dropped while the automation was paused can still be reached", async () => {
    await scene();
    await db.automation.update({ where: { id: automationId }, data: { active: false } });
    await drain();
    assert.equal((await run("W1")).state, "ABANDONED");
    await startDirectSend(await account(), automationId, input);
    await drain();
    assert.ok(take().some((o) => JSON.stringify(o.to) === '{"comment_id":"W1"}'));
  });

  test("an interrupted start can be repeated without losing anyone", async () => {
    await scene();
    await db.run.update({ where: { commentId: "W1" }, data: { state: "DIRECT" } }); // held, but never queued
    assert.equal((await startDirectSend(await account(), automationId, input))!.dms, 3);
  });

  test("a closed 24h window isn't used", async () => {
    await scene();
    await db.run.update({ where: { commentId: "T1" }, data: { lastUserMessageAt: new Date(Date.now() - 25 * 3600e3) } });
    const p = await previewDirectSend(await account(), automationId, URL2);
    assert.deepEqual([p!.window, p!.unreachable], [0, 3]);
  });

  test("a window that closes while waiting is not messaged", async () => {
    await scene();
    await startDirectSend(await account(), automationId, input);
    await db.directSend.updateMany({ data: { expiresAt: new Date(0) } });
    await drain();
    assert.deepEqual(take(), []);
    assert.deepEqual((await directSendStatus(accountId, automationId)).DM, { EXPIRED: 3 });
    assert.equal((await run("W1")).state, "EXPIRED");
  });

  test("the rest get a public reply only when asked for", async () => {
    await scene();
    assert.deepEqual(await startDirectSend(await account(), automationId, { ...input, publicReplies: ["Comment again"] }), { dms: 3, publicReplies: 2 });
    await drain();
    assert.equal(take().filter((o) => o.kind === "public_reply" && o.text === "Comment again").length, 2);
  });

  test("shares the hourly DM cap with the automation", async () => {
    await scene(); // two opening DMs sent
    process.env.MAX_DMS_PER_HOUR = "3";
    await startDirectSend(await account(), automationId, input);
    await drain();
    assert.equal(take().length, 1);
    assert.deepEqual((await directSendStatus(accountId, automationId)).DM, { SENT: 1, QUEUED: 2 });
  });

  test("rate limits hold the send, and a refused button falls back to plain text", async () => {
    await scene();
    await startDirectSend(await account(), automationId, input);
    failures = [{ match: "/me/messages", times: 1, status: 400, code: 4 }];
    await drain();
    assert.deepEqual(take(), []);
    assert.deepEqual((await directSendStatus(accountId, automationId)).DM, { QUEUED: 3 });
    failures = [{ match: "/me/messages", times: 1, status: 400, code: 100 }];
    await db.directSend.updateMany({ data: { nextAttemptAt: new Date(0) } });
    await processQueue();
    const out = take();
    assert.equal(out.length, 3);
    assert.equal(out[0].text, `Here it is\n\n${URL2}`);
  });
});

describe("statistics", () => {
  test("activity per hour adds up, for this account and period only", async () => {
    const { hourlyActivity, overview } = await import("../src/lib/stats.ts");
    await makeAutomation({ triggerType: "ANY_COMMENT", name: "Comment SHIP for it" });
    const hour = Math.floor(Date.now() / 3600e3) * 3600e3 - 5 * 3600e3;
    const add = (id: string, at: number, over: object = {}) =>
      db.run.create({ data: { accountId, automationId, commentId: id, commentText: "x", mediaId: "REEL1", igsid: id, state: "PRIVATE_REPLIED", createdAt: new Date(at), ...over } });
    await add("s1", hour, { state: "DELIVERED", followGainedAt: new Date() });
    await add("s2", hour + 3599e3);
    await add("s3", hour + 3600e3);
    await add("s4", hour - 40 * 864e5, { state: "DELIVERED" });
    assert.deepEqual(await hourlyActivity(accountId), [[hour, 2, 1, 1], [hour + 3600e3, 1, 0, 0]]);
    assert.deepEqual(await hourlyActivity("someone-else"), []);
    const { all, top } = await overview(accountId);
    assert.deepEqual([all.runs, all.delivered], [4, 2]);
    assert.deepEqual([top[0].delivered, top[0].runs, top[0].word], [1, 3, "SHIP"]);
  });
});
