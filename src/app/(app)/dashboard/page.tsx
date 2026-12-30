import Link from "next/link";
import { redirect } from "next/navigation";
import { requireAccount, sessionAccountId } from "@/lib/session";
import { overview } from "@/lib/stats";
import { ReelCard } from "@/components/AutomationsView";
import { DailyChart } from "@/components/DailyChart";
import { ReconnectBanner } from "@/components/ReconnectBanner";
import { STATES } from "@/components/RunsTable";
import { LocalTime } from "@/components/LocalTime";

export const dynamic = "force-dynamic";

const fmt = (n: number) => n.toLocaleString("en-US");

export default async function Dashboard({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  if ((await searchParams).tab === "activity") redirect("/activity");
  // The cookie already names the account, so its data loads alongside the account check instead of after it.
  const accountId = await sessionAccountId();
  if (!accountId) redirect("/");
  const [account, { all, hours, latest, top, topDays }] = await Promise.all([requireAccount(), overview(accountId)]);

  const share = (n: number, of: number) => (of > 0 ? Math.min(100, Math.round((n / of) * 100)) : 0);
  const steps: { label: string; n: number; lead?: boolean }[] = [
    { label: "Commented", n: all.runs },
    { label: "Got a DM", n: all.dmsSent },
    { label: "Tapped the button", n: all.taps },
    { label: "Got the link", n: all.delivered, lead: true },
    // Only counted for automations with a link button; links written in the message can't be.
    ...(all.clicks > 0 ? [{ label: "Opened the link", n: all.clicks }] : []),
    { label: "Followed you", n: all.followers },
  ];

  return (
    <>
      <header className="page-head">
        <h1>Home</h1>
        <Link href="/automations/new" className="btn btn-primary phone-only">
          New automation
        </Link>
      </header>
      <ReconnectBanner account={account} />

      <div className="home-top">
        <DailyChart hours={hours} now={Date.now()} />
        <section className="card funnel">
          <div>
            <h2>From comment to link</h2>
            <span className="small muted">Everyone so far</span>
          </div>
          <ol>
            {steps.map((s) => (
              <li key={s.label} data-lead={s.lead}>
                <span>{s.label}</span>
                <span className="muted">{share(s.n, all.runs)}%</span>
                <b>{fmt(s.n)}</b>
                <span className="funnel-bar" aria-hidden>
                  <span style={{ width: `${share(s.n, all.runs)}%` }} />
                </span>
              </li>
            ))}
          </ol>
        </section>
      </div>

      {top.length > 0 && (
        <section className="stack">
          <div className="section-title">
            <h2>
              Best reels <span className="muted">last {topDays} days</span>
            </h2>
            <Link href="/automations" className="more">
              All automations
            </Link>
          </div>
          <div className="reels one-row">
            {top.map((a) => (
              <ReelCard key={a.id} a={a} />
            ))}
          </div>
        </section>
      )}

      <section className="stack">
        <div className="section-title">
          <h2>Latest activity</h2>
          <Link href="/activity" className="more">
            All activity
          </Link>
        </div>
        {latest.length === 0 ? (
          <div className="card empty">
            <p className="muted">Nothing yet. Comments that match an automation show up here.</p>
            <Link href="/automations/new" className="btn btn-primary">
              New automation
            </Link>
          </div>
        ) : (
          <ul className="card latest">
            {latest.map((r) => {
              const s = STATES[r.state] ?? { label: r.state, tone: "" };
              return (
                <li key={r.id}>
                  <strong>{r.username ?? r.igsid}</strong>
                  <span className="latest-text">
                    “{r.commentText}” <span className="muted">on {r.automationName}</span>
                  </span>
                  <span className="status" data-tone={s.tone}>
                    {s.label}
                  </span>
                  <span className="small muted">
                    <LocalTime iso={r.createdAt} mode="time" />
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}
