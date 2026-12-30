"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { AutomationInput } from "@/lib/automation-schema";
import { ChipsInput } from "./ChipsInput";
import { MediaPicker, type PickedMedia } from "./MediaPicker";
import { ReplyVariations } from "./ReplyVariations";
import { DmPreview } from "./DmPreview";

type FieldErrors = Partial<Record<keyof AutomationInput, string[]>>;

function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className="switch" onClick={() => onChange(!checked)} />
  );
}

function formatDelay(s: number) {
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return `${m} minute${m === 1 ? "" : "s"}${rest ? ` ${rest} s` : ""}`;
}

function Choice({ active, onClick, title, hint }: { active: boolean; onClick: () => void; title: string; hint: string }) {
  return (
    <button type="button" className="choice" aria-pressed={active} onClick={onClick}>
      <strong>{title}</strong>
      <span className="small muted">{hint}</span>
    </button>
  );
}

/** A name from the picked reels' captions: the first line, without hashtags, the way CSV imports name them. */
function nameFromMedia(scope: AutomationInput["mediaScope"], picked: PickedMedia[]) {
  if (scope === "ALL_MEDIA") return "All posts & reels";
  if (picked.length === 0) return null;
  const line =
    (picked[0].caption ?? "")
      .split(/\r?\n/)
      .map((l) => l.replace(/#[\p{L}\p{N}_]+/gu, "").replace(/\s+/g, " ").trim())
      .find(Boolean) ?? "";
  const base = line.length > 60 ? `${line.slice(0, 60).replace(/\s+\S*$/, "")}…` : line || "Untitled reel";
  return picked.length > 1 ? `${base} + ${picked.length - 1} more` : base;
}

export function AutomationForm({ id, initial, username }: { id?: string; initial: AutomationInput; username: string }) {
  const [v, setV] = useState<AutomationInput>(initial);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A new automation is named after the reel it runs on until the name is edited by hand.
  const [nameTouched, setNameTouched] = useState(Boolean(id));
  const [editingName, setEditingName] = useState(false);
  const [catchUp, setCatchUp] = useState(false);
  const [delayUnit, setDelayUnit] = useState<"sec" | "min">(
    initial.replyDelaySeconds >= 60 && initial.replyDelaySeconds % 60 === 0 ? "min" : "sec",
  );
  const router = useRouter();
  const dirty = v !== initial && JSON.stringify(v) !== JSON.stringify(initial);

  const set = <K extends keyof AutomationInput>(key: K, value: AutomationInput[K]) => setV((prev) => ({ ...prev, [key]: value }));
  const autoName = (scope: AutomationInput["mediaScope"], picked: PickedMedia[]) => {
    if (nameTouched) return {};
    const name = nameFromMedia(scope, picked);
    return name ? { name } : {};
  };
  const setScope = (scope: AutomationInput["mediaScope"]) => setV((prev) => ({ ...prev, mediaScope: scope, ...autoName(scope, prev.mediaPreview) }));
  const err = (key: keyof AutomationInput) => errors[key]?.[0] && <span className="error">{errors[key]![0]}</span>;

  async function save() {
    setSaving(true);
    setErrors({});
    setFormError(null);
    const res = await fetch(id ? `/api/automations/${id}` : "/api/automations", {
      method: id ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(v),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      let target = "/automations";
      if (catchUp && v.active && json.id) {
        // The automation is saved either way; the activity page shows how the catch-up went.
        const r = await fetch(`/api/automations/${json.id}/existing-comments`, { method: "POST" });
        const out = await r.json().catch(() => ({}));
        const q: Record<string, string> = r.ok
          ? Object.fromEntries(
              ["queued", "tooOld", "skipped", "found", "own", "noCommenter", "notMatching", "posts"].map((k) => [k === "queued" ? "caughtUp" : k, String(out[k] ?? 0)]),
            )
          : { catchUpError: String(out.error ?? "Couldn't load the existing comments") };
        target = `/activity?${new URLSearchParams(q)}`;
      }
      setSaving(false);
      // Pages behind the login are never served from the client cache, so this loads fresh data.
      router.push(target);
      return;
    }
    setSaving(false);
    setErrors(json.error?.fieldErrors ?? {});
    setFormError(json.error?.formErrors?.[0] ?? (typeof json.error === "string" ? json.error : "Please fix the highlighted fields"));
  }

  async function remove() {
    if (!id) return;
    if (!confirmDelete) return setConfirmDelete(true);
    setSaving(true);
    const res = await fetch(`/api/automations/${id}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      setSaving(false);
      setConfirmDelete(false);
      return setFormError("Couldn't delete the automation. Try again.");
    }
    router.push("/automations");
  }

  return (
    <div className="editor">
      <div className="stack">
        <section className="card stack">
          <div className="field">
            <span className="small muted">Automation name</span>
            {editingName ? (
              <div className="row" style={{ flexWrap: "nowrap" }}>
                <input
                  type="text"
                  autoFocus
                  maxLength={80}
                  value={v.name}
                  aria-label="Automation name"
                  onChange={(e) => {
                    setNameTouched(true);
                    set("name", e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === "Escape") setEditingName(false);
                  }}
                  onBlur={() => setEditingName(false)}
                />
                <button type="button" className="btn btn-sm" onClick={() => setEditingName(false)}>
                  Done
                </button>
              </div>
            ) : (
              <div className="name-display">
                <strong className={v.name.trim() ? "" : "muted"}>{v.name.trim() || "Untitled automation"}</strong>
                <button type="button" className="btn btn-sm" onClick={() => setEditingName(true)}>
                  Edit
                </button>
              </div>
            )}
            {!nameTouched && <span className="small muted">Filled in from the reel you pick. Edit it any time.</span>}
            {err("name")}
          </div>
          <hr />
          <div className="section-title">
            <div>
              <strong>{v.active ? "On" : "Paused"}</strong>
              <div className="small muted">{v.active ? "Answers new comments" : "New comments are ignored"}</div>
            </div>
            <Switch checked={v.active} onChange={(c) => set("active", c)} label="Active" />
          </div>
        </section>

        <section className="card stack">
          <h2>
            <span className="step">1</span>Where should it run?
          </h2>
          <div className="choices">
            <Choice active={v.mediaScope === "SPECIFIC_MEDIA"} onClick={() => setScope("SPECIFIC_MEDIA")} title="Specific posts or reels" hint="Pick one or more from your feed" />
            <Choice active={v.mediaScope === "ALL_MEDIA"} onClick={() => setScope("ALL_MEDIA")} title="All posts & reels" hint="Including ones you post later" />
          </div>
          {v.mediaScope === "SPECIFIC_MEDIA" && (
            <MediaPicker
              selected={v.mediaPreview}
              onChange={(picked) =>
                setV((prev) => ({ ...prev, mediaPreview: picked, mediaIds: picked.map((p) => p.id), ...autoName(prev.mediaScope, picked) }))
              }
            />
          )}
          {err("mediaIds")}
        </section>

        <section className="card stack">
          <h2>
            <span className="step">2</span>Which comments trigger it?
          </h2>
          <div className="choices">
            <Choice active={v.triggerType === "ANY_COMMENT"} onClick={() => set("triggerType", "ANY_COMMENT")} title="Any comment" hint="Every commenter gets the DM" />
            <Choice active={v.triggerType === "KEYWORDS"} onClick={() => set("triggerType", "KEYWORDS")} title="Comments with keywords" hint="e.g. LINK, guide, price" />
          </div>
          {v.triggerType === "KEYWORDS" && (
            <label className="field">
              Keywords
              <span className="hint">Not case-sensitive. Matches whole words, so &quot;link&quot; won&apos;t match &quot;unlinked&quot;. Press Enter to add.</span>
              <ChipsInput value={v.keywords} onChange={(k) => set("keywords", k)} placeholder="Add keyword…" />
              {err("keywords")}
            </label>
          )}
        </section>

        <section className="card stack">
          <div className="section-title">
            <h2>
              <span className="step">3</span>Reply to the comment publicly
            </h2>
            <Switch checked={v.publicReplyEnabled} onChange={(c) => set("publicReplyEnabled", c)} label="Public reply" />
          </div>
          {v.publicReplyEnabled && (
            <div className="field">
              <strong className="small" style={{ display: "block" }}>Reply variations</strong>
              <span className="small muted" style={{ display: "block" }}>One is picked at random each time, so your replies don&apos;t look like spam. Empty boxes are skipped.</span>
              <ReplyVariations value={v.publicReplies} onChange={(r) => set("publicReplies", r)} />
              {err("publicReplies")}
            </div>
          )}
        </section>

        <section className="card stack">
          <h2>
            <span className="step">4</span>Opening DM
          </h2>
          <p className="small muted" style={{ margin: 0 }}>
            Instagram allows only one DM in reply to a comment. When the person taps this button, you can send them more messages (and check whether they follow you).
          </p>
          <label className="field">
            Message
            <textarea value={v.openingMessage} onChange={(e) => set("openingMessage", e.target.value)} />
            {err("openingMessage")}
          </label>
          <label className="field">
            Button label
            <input type="text" maxLength={20} value={v.openingButton} onChange={(e) => set("openingButton", e.target.value)} />
            {err("openingButton")}
          </label>
          <div className="field">
            Delay before replying
            <div className="row">
              <input
                type="number"
                min={0}
                max={delayUnit === "min" ? 4 : 240}
                step={delayUnit === "min" ? "any" : 1}
                value={delayUnit === "min" ? v.replyDelaySeconds / 60 : v.replyDelaySeconds}
                onChange={(e) => {
                  const n = Math.max(0, Number(e.target.value) || 0);
                  set("replyDelaySeconds", Math.round(delayUnit === "min" ? n * 60 : n));
                }}
                style={{ maxWidth: 120 }}
                aria-label="Delay"
              />
              <select value={delayUnit} onChange={(e) => setDelayUnit(e.target.value as "sec" | "min")} style={{ maxWidth: 140 }} aria-label="Delay unit">
                <option value="sec">Seconds</option>
                <option value="min">Minutes</option>
              </select>
            </div>
            <span className="small muted">
              The public reply and this DM go out about {formatDelay(v.replyDelaySeconds)} after the comment (a few random seconds are
              added so it doesn&apos;t look automated). Up to 4 minutes.
            </span>
            {err("replyDelaySeconds")}
          </div>
        </section>

        <section className="card stack">
          <div className="section-title">
            <h2>
              <span className="step">5</span>Ask to follow before sending the link
            </h2>
            <Switch checked={v.askToFollow} onChange={(c) => set("askToFollow", c)} label="Ask to follow" />
          </div>
          {v.askToFollow && (
            <>
              <label className="field">
                Message for people who don&apos;t follow you yet
                <textarea value={v.followMessage} onChange={(e) => set("followMessage", e.target.value)} />
                {err("followMessage")}
              </label>
              <div className="choices">
                <label className="field">
                  &quot;Visit profile&quot; button
                  <input type="text" maxLength={20} value={v.followVisitLabel} onChange={(e) => set("followVisitLabel", e.target.value)} />
                  {err("followVisitLabel")}
                </label>
                <label className="field">
                  &quot;I&apos;m following&quot; button
                  <input type="text" maxLength={20} value={v.followConfirmLabel} onChange={(e) => set("followConfirmLabel", e.target.value)} />
                  {err("followConfirmLabel")}
                </label>
              </div>
              <div className="choices">
                <label className="field">
                  Ask up to
                  <span className="hint">Times we re-send the follow request</span>
                  <input type="number" min={1} max={10} value={v.followMaxAttempts} onChange={(e) => set("followMaxAttempts", Number(e.target.value) || 1)} />
                </label>
                <label className="field">
                  If they still don&apos;t follow
                  <span className="hint">After the last attempt</span>
                  <select value={v.followOnFail} onChange={(e) => set("followOnFail", e.target.value as AutomationInput["followOnFail"])}>
                    <option value="SEND_ANYWAY">Send the link anyway</option>
                    <option value="STOP">Don&apos;t send the link</option>
                  </select>
                </label>
              </div>
            </>
          )}
        </section>

        <section className="card stack">
          <h2>
            <span className="step">6</span>Final DM
          </h2>
          <label className="field">
            Message
            <textarea value={v.linkMessage} onChange={(e) => set("linkMessage", e.target.value)} />
            {err("linkMessage")}
          </label>
          <div className="choices">
            <label className="field">
              Link URL <span className="small muted">(optional)</span>
              <input type="url" value={v.linkUrl} onChange={(e) => set("linkUrl", e.target.value)} placeholder="https://" />
              <span className="small muted">Leave empty to send only the message, without a button.</span>
              {err("linkUrl")}
            </label>
            {v.linkUrl.trim() && (
              <label className="field">
                Button label
                <input type="text" maxLength={20} value={v.linkButtonLabel} onChange={(e) => set("linkButtonLabel", e.target.value)} />
                {err("linkButtonLabel")}
              </label>
            )}
          </div>
        </section>

        <section className="card stack">
          <div className="section-title">
            <div>
              <h2>Only once per person</h2>
              <span className="small muted">Skip people who already went through this automation</span>
            </div>
            <Switch checked={v.oncePerUser} onChange={(c) => set("oncePerUser", c)} label="Once per person" />
          </div>
          <hr />
          <div className="section-title">
            <div>
              <h2>Reply to existing comments</h2>
              <span className="small muted">
                When you save, also reply to matching comments already on {v.mediaScope === "ALL_MEDIA" ? "your latest 10 posts" : "these posts"}.
                Instagram only allows the DM within 7 days of a comment, so older ones are skipped. People who already got this
                automation are skipped too.
              </span>
            </div>
            <Switch checked={catchUp} onChange={setCatchUp} label="Reply to existing comments" />
          </div>
        </section>

        {formError && <div className="banner-error">{formError}</div>}
        <div className="savebar">
          <button type="button" className="btn btn-primary" disabled={saving} onClick={save}>
            {saving ? "Saving…" : id ? "Save changes" : "Create automation"}
          </button>
          <button type="button" className="btn" onClick={() => router.push("/automations")}>
            Cancel
          </button>
          {id && dirty && <span className="small muted">Unsaved changes</span>}
          {id && (
            <button type="button" className="btn btn-danger" disabled={saving} onClick={remove} style={{ marginLeft: "auto" }}>
              {confirmDelete ? "Click again to delete" : "Delete"}
            </button>
          )}
        </div>
      </div>

      <aside className="editor-preview stack">
        <span className="small muted">Preview</span>
        <DmPreview v={v} username={username} />
      </aside>
    </div>
  );
}
