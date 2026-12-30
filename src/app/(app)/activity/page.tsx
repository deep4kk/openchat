import { redirect } from "next/navigation";
import { requireAccount, sessionAccountId } from "@/lib/session";
import { latestRuns } from "@/lib/stats";
import { ActivityFeed } from "@/components/ActivityFeed";
import { ReconnectBanner } from "@/components/ReconnectBanner";

export const dynamic = "force-dynamic";
export const metadata = { title: "Activity · ReplyHUB" };

/** The page goes through this many of the newest comments in the browser. */
const FEED_LIMIT = 500;

type Search = Partial<Record<"caughtUp" | "tooOld" | "skipped" | "found" | "own" | "noCommenter" | "notMatching" | "posts" | "catchUpError", string>>;

export default async function Activity({ searchParams }: { searchParams: Promise<Search> }) {
  const accountId = await sessionAccountId();
  if (!accountId) redirect("/");
  const [search, account, runs] = await Promise.all([searchParams, requireAccount(), latestRuns(accountId, FEED_LIMIT)]);
  const caughtUp = Number(search.caughtUp ?? NaN);
  const tooOld = Number(search.tooOld ?? 0);

  return (
    <>
      <header className="page-head">
        <h1>Activity</h1>
      </header>
      <ReconnectBanner account={account} />

      {Number.isFinite(caughtUp) && (
        <div className="banner-ok">
          {caughtUp > 0
            ? `Replying to ${caughtUp} existing comment${caughtUp === 1 ? "" : "s"}, a few seconds apart. Watch them come in below.`
            : "No existing comments needed a reply."}
          {tooOld > 0 && ` ${tooOld} matching comment${tooOld === 1 ? " was" : "s were"} older than 7 days, which Instagram doesn't allow a DM for.`}
          {search.found !== undefined && (
            <div className="small" style={{ marginTop: 6 }}>
              Instagram returned {search.found} comment{search.found === "1" ? "" : "s"} on {search.posts} post
              {search.posts === "1" ? "" : "s"}: {search.own} from your own account (always ignored), {search.notMatching} didn&apos;t
              match the trigger, {search.noCommenter} without the commenter&apos;s ID, {search.skipped} already handled or same person
              again.
            </div>
          )}
        </div>
      )}
      {search.catchUpError && (
        <div className="banner-error">Automation saved, but replying to existing comments failed: {search.catchUpError}</div>
      )}

      <section className="card">
        <ActivityFeed runs={runs} capped={runs.length === FEED_LIMIT} />
      </section>
    </>
  );
}
