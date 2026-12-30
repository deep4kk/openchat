import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { Account } from "@prisma/client";

const KEY = "test-key-test-key-test-key-test-key";
process.env.TOKEN_ENCRYPTION_KEY = KEY;
process.env.DATABASE_URL ??= "file:./unused.db";
const { freshThumbnails, isExpired } = await import("../src/lib/thumbnails.ts");
const { encrypt } = await import("../src/lib/crypto.ts");
const { askedWord } = await import("../src/lib/caption.ts");

let calls = 0;
let pages: object[] = [];
globalThis.fetch = (async () => {
  const page = pages[calls++];
  return page ? new Response(JSON.stringify(page)) : new Response(JSON.stringify({ error: { message: "no", code: 190 } }), { status: 400 });
}) as typeof fetch;
const account = (id: string) => ({ id, accessToken: encrypt("tok", KEY), tokenExpiresAt: new Date(Date.now() + 50 * 864e5) }) as Account;
const reel = (id: string) => ({ id, media_type: "VIDEO", media_url: "https://cdn/video.mp4", thumbnail_url: `https://cdn/${id}.jpg` });

beforeEach(() => {
  calls = 0;
});

test("covers are looked up page by page, only as far as needed, and then remembered", async () => {
  const next = (after: string) => ({ paging: { cursors: { after }, next: "https://next" } });
  pages = [{ data: [reel("1"), reel("2")], ...next("a") }, { data: [{ id: "3", media_type: "IMAGE", media_url: "https://cdn/3.jpg" }], ...next("b") }, { data: [reel("4")] }];
  const a = account("pages");
  assert.deepEqual(await freshThumbnails(a, ["1", "3"]), { "1": "https://cdn/1.jpg", "3": "https://cdn/3.jpg" });
  assert.equal(calls, 2);
  await freshThumbnails(a, ["1", "3"]);
  assert.equal(calls, 2);
});

test("a video file is never used as a cover, and an Instagram error just means no covers", async () => {
  pages = [{ data: [{ id: "1", media_type: "VIDEO", media_url: "https://cdn/video.mp4" }] }];
  assert.deepEqual(await freshThumbnails(account("video"), ["1"]), {});
  pages = [];
  assert.deepEqual(await freshThumbnails(account("error"), ["1"]), {});
});

test("expired image links are recognised", () => {
  const link = (ms: number) => `https://cdn/x.jpg?a=1&oe=${Math.floor(ms / 1000).toString(16).toUpperCase().padStart(8, "0")}&b=2`;
  assert.equal(isExpired(link(Date.now() - 1000)), true);
  assert.equal(isExpired(link(Date.now() + 60_000)), false);
  assert.equal(isExpired("https://cdn/x.jpg"), false);
});

test("the label is the word in capitals that the caption asks for", () => {
  assert.equal(askedWord(["Follow and comment API, and I'll DM you"]), "API");
  assert.equal(askedWord([undefined, 'Follow and comment "GIFT" and I will']), "GIFT");
  assert.equal(askedWord(["Please comment below", "comment MEDIC…"]), null);
});
