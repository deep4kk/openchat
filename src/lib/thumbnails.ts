import type { Account } from "@prisma/client";
import { listMedia, tokenFor } from "./instagram";

const FRESH_MS = 6 * 3600e3;
const RETRY_MS = 5 * 60e3;
const MAX_PAGES = 6;

type Entry = { until: number; urls: Promise<Record<string, string>> };
const cache = new Map<string, Entry>();

/** Instagram's image links are signed and stop working after a while; `oe` holds the expiry as hex seconds. */
export function isExpired(url: string, now = Date.now()) {
  const oe = url.match(/[?&]oe=([0-9a-f]{8})(?:&|$)/i)?.[1];
  return oe !== undefined && parseInt(oe, 16) * 1000 <= now;
}

async function load(account: Account, wanted: string[]) {
  const token = await tokenFor(account);
  const missing = new Set(wanted);
  const urls: Record<string, string> = {};
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES && missing.size > 0; page++) {
    const { data, paging } = await listMedia(token, after, 100);
    for (const m of data) {
      const url = m.thumbnail_url ?? (m.media_type === "VIDEO" ? undefined : m.media_url);
      if (missing.delete(m.id) && url) urls[m.id] = url;
    }
    after = paging?.next ? paging.cursors?.after : undefined;
    if (!after) break;
  }
  return urls;
}

/** Working image links for these posts. Asked from Instagram once every few hours per account; empty if it can't answer. */
export function freshThumbnails(account: Account, mediaIds: string[]): Promise<Record<string, string>> {
  const key = `${account.id}:${mediaIds.length}`;
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.urls;
  const entry: Entry = {
    until: Date.now() + FRESH_MS,
    urls: load(account, mediaIds).catch(() => {
      entry.until = Date.now() + RETRY_MS;
      return {};
    }),
  };
  cache.set(key, entry);
  return entry.urls;
}
