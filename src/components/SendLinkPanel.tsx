"use client";

import { useCallback, useEffect, useState } from "react";

type Preview = {
  people: number;
  window: number;
  reply: number;
  unreachable: number;
  publicTargets: number;
  already: number;
  unknown: number;
  firstExpiry: string | null;
};
type Counts = Record<string, number>;
type Status = { DM: Counts; PUBLIC: Counts; lastError: string | null };

const POLL_MS = 20_000;
const waiting = (c: Counts) => (c.QUEUED ?? 0) + (c.SENDING ?? 0);
const total = (c: Counts) => Object.values(c).reduce((a, b) => a + b, 0);

function Progress({ label, counts }: { label: string; counts: Counts }) {
  if (!total(counts)) return null;
  const missed = (counts.FAILED ?? 0) + (counts.EXPIRED ?? 0);
  return (
    <p style={{ margin: 0 }}>
      <strong>{label}:</strong> {counts.SENT ?? 0} sent, {waiting(counts)} waiting
      {missed > 0 && `, ${missed} couldn't be sent`}
      {(counts.SKIPPED ?? 0) > 0 && `, ${counts.SKIPPED} already handled by the automation`}
    </p>
  );
}

/** Sends one link to everyone who commented on this automation's posts, as far as Instagram allows it. */
export function SendLinkPanel({ id, linkUrl, askToFollow, oncePerUser }: { id: string; linkUrl: string; askToFollow: boolean; oncePerUser: boolean }) {
  const [url, setUrl] = useState(linkUrl);
  const [message, setMessage] = useState("Hey! Here's the link you asked for in the comments 👇");
  const [buttonLabel, setButtonLabel] = useState("Open link");
  const [nudge, setNudge] = useState(false);
  const [replies, setReplies] = useState("The link is ready! Tap the button in my DM, or comment again and I'll send it 🙌\nSent you a DM earlier, tap the button there to get the link. No DM? Just comment again 👍");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState<"preview" | "send" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const post = useCallback(
    async (body: object) => {
      const res = await fetch(`/api/automations/${id}/send-link`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? "Something went wrong. Try again.");
      return json;
    },
    [id],
  );

  const active = status !== null && waiting(status.DM) + waiting(status.PUBLIC) > 0;
  useEffect(() => {
    const load = () => post({ action: "status" }).then(setStatus, () => {});
    if (status === null) void load();
    if (!active) return;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [post, active, status === null]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run(action: "preview" | "send") {
    setBusy(action);
    setError(null);
    try {
      if (action === "preview") setPreview(await post({ action, url: url.trim() }));
      else {
        const publicReplies = nudge ? replies.split("\n").map((r) => r.trim()).filter(Boolean) : [];
        setStatus(await post({ action, url: url.trim(), message, buttonLabel, publicReplies }));
        setPreview(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  const dms = preview ? preview.window + preview.reply : 0;
  const publicCount = preview && nudge ? preview.publicTargets : 0;

  return (
    <section className="card stack" style={{ marginTop: 20 }}>
      <div>
        <h2>Send a link to everyone who commented</h2>
        <span className="small muted">
          Goes to people who already commented on this automation&apos;s posts, whether or not they follow you or already got the
          automation. Nobody gets the same link twice from here.
        </span>
      </div>

      {status && (total(status.DM) > 0 || total(status.PUBLIC) > 0) && (
        <div className="banner-ok stack">
          <Progress label="DMs" counts={status.DM} />
          <Progress label="Public replies" counts={status.PUBLIC} />
          {active && <span className="small">Keep this page open while it sends.</span>}
          {status.lastError && <span className="small">Latest note: {status.lastError}</span>}
        </div>
      )}

      <label className="field">
        Link
        <input type="url" value={url} onChange={(e) => { setUrl(e.target.value); setPreview(null); }} placeholder="https://" />
      </label>
      <label className="field">
        Message
        <textarea value={message} maxLength={640} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <label className="field">
        Button label
        <input type="text" value={buttonLabel} maxLength={20} onChange={(e) => setButtonLabel(e.target.value)} />
      </label>

      {preview && (
        <div className="stack">
          <p style={{ margin: 0 }}>
            <strong>{dms} of {preview.people} people can get the link by DM now:</strong> {preview.window} tapped your button in the last 24
            hours, {preview.reply} have a comment from the last 7 days that hasn&apos;t had its DM yet.
            {preview.already > 0 && ` ${preview.already} already got this link or are waiting for it.`}
            {preview.unknown > 0 && ` Instagram didn't say who wrote ${preview.unknown} more comments.`}
          </p>
          {preview.firstExpiry && (
            <p className="small muted" style={{ margin: 0 }}>The first 24-hour window closes {new Date(preview.firstExpiry).toLocaleString()}.</p>
          )}
          {preview.unreachable > 0 && (
            <>
              <p style={{ margin: 0 }}>
                <strong>{preview.unreachable} can&apos;t be messaged</strong> until they tap your button or comment again. You can ask them to
                with a public reply under their comment.
              </p>
              {(askToFollow || oncePerUser) && (
                <div className="banner-warn">
                  Before asking them, turn off {[askToFollow && "Ask to follow", oncePerUser && "Only once per person"].filter(Boolean).join(" and ")} above
                  and save. Otherwise {oncePerUser ? "commenting again does nothing" : "they have to follow you first"}
                  {askToFollow && oncePerUser ? " and tapping still asks them to follow" : ""}.
                </div>
              )}
              <label className="row small">
                <input type="checkbox" checked={nudge} disabled={oncePerUser} onChange={(e) => setNudge(e.target.checked)} />
                Also reply publicly to {preview.publicTargets} people
              </label>
              {nudge && (
                <label className="field">
                  Public replies
                  <span className="hint">One per line. Each person gets one of them at random.</span>
                  <textarea value={replies} onChange={(e) => setReplies(e.target.value)} />
                </label>
              )}
            </>
          )}
        </div>
      )}

      {error && <div className="banner-error">{error}</div>}
      <div className="row">
        <button type="button" className="btn" disabled={busy !== null || !url.trim()} onClick={() => run("preview")}>
          {busy === "preview" ? "Counting…" : "Check who can get it"}
        </button>
        {preview && dms + publicCount > 0 && (
          <button type="button" className="btn btn-primary" disabled={busy !== null || !message.trim() || !buttonLabel.trim()} onClick={() => run("send")}>
            {busy === "send" ? "Starting…" : `Send ${dms} DMs${publicCount ? ` and ${publicCount} public replies` : ""}`}
          </button>
        )}
      </div>
    </section>
  );
}
