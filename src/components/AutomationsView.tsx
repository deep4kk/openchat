"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { ActiveToggle } from "./ActiveToggle";
import { Icon } from "./Icons";
import { LocalTime } from "./LocalTime";
import { Pager } from "./Pager";
import { ReelThumb } from "./ReelThumb";
import { usePageSize } from "./usePageSize";

export type AutomationRow = {
  id: string;
  name: string;
  active: boolean;
  where: string;
  trigger: string;
  /** The word people are asked to comment, if there is one. */
  word: string | null;
  mediaId: string | null;
  thumbnail: string | null;
  followGate: boolean;
  runs: number;
  dmsSent: number;
  taps: number;
  delivered: number;
  clicks: number;
  followers: number;
  /** ISO timestamp */
  createdAt: string;
};

type SortKey = "createdAt" | "runs" | "dmsSent" | "taps" | "delivered" | "clicks" | "followers";
type Sort = { key: SortKey; dir: "asc" | "desc" };

/** The sortable columns, in table order. */
const SORTABLE: { key: SortKey; label: string; menu: string }[] = [
  { key: "createdAt", label: "Created", menu: "Newest" },
  { key: "runs", label: "Comments", menu: "Most comments" },
  { key: "dmsSent", label: "DMs sent", menu: "Most DMs sent" },
  { key: "taps", label: "Taps", menu: "Most taps" },
  { key: "delivered", label: "Links sent", menu: "Most links sent" },
  { key: "clicks", label: "Clicks", menu: "Most clicks" },
  { key: "followers", label: "New followers", menu: "Most new followers" },
];
const SHOW = [
  { key: "all", label: "All", test: () => true },
  { key: "on", label: "On", test: (a: AutomationRow) => a.active },
  { key: "paused", label: "Paused", test: (a: AutomationRow) => !a.active },
];
const LAYOUT_KEY = "autodm:automations-layout";
const fmt = (n: number) => n.toLocaleString("en-US");

/** Header that sorts by its column: first click puts the highest (or newest) on top, the next flips it. */
function SortHeader({ col, sort, onSort }: { col: (typeof SORTABLE)[number]; sort: Sort; onSort: (s: Sort) => void }) {
  const active = sort.key === col.key;
  return (
    <th aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button
        type="button"
        className="sort"
        data-active={active}
        onClick={() => onSort({ key: col.key, dir: active && sort.dir === "desc" ? "asc" : "desc" })}
        title={`Sort by ${col.label.toLowerCase()}`}
      >
        {col.label}
        <span className="sort-arrow" aria-hidden>
          {active ? (sort.dir === "desc" ? "↓" : "↑") : "↕"}
        </span>
      </button>
    </th>
  );
}

/** One reel: its cover, how many links it sent, and its name. */
export function ReelCard({ a, toggle }: { a: AutomationRow; toggle?: boolean }) {
  return (
    <article className="reel" data-off={!a.active}>
      <Link href={`/automations/${a.id}`} className="reel-link">
        <span className="reel-cover">
          <ReelThumb mediaId={a.mediaId} thumbnail={a.thumbnail} word={a.word} />
          {!a.active && <span className="reel-paused">Paused</span>}
          <span className="reel-count">{fmt(a.delivered)} sent</span>
        </span>
        <span className="reel-name">{a.name}</span>
      </Link>
      <div className="reel-meta">
        <span className="small muted">
          {fmt(a.runs)} comments{!toggle && a.followers > 0 && ` · ${fmt(a.followers)} followers`}
        </span>
        {toggle && <ActiveToggle id={a.id} active={a.active} />}
      </div>
    </article>
  );
}

export function AutomationsView({ automations }: { automations: AutomationRow[] }) {
  const [layout, setLayout] = useState<"grid" | "list">("grid");
  const [page, setPage] = useState(0);
  const [size, setSize] = usePageSize("automation-cards", 15);
  const [sort, setSort] = useState<Sort>({ key: "createdAt", dir: "desc" });
  const [query, setQuery] = useState("");
  const [show, setShow] = useState("all");
  useEffect(() => {
    try {
      if (localStorage.getItem(LAYOUT_KEY) === "list") setLayout("list");
    } catch {}
  }, []);
  // Clicks can only be counted on link buttons; without any, the column would be all zeros.
  const columns = SORTABLE.filter((c) => c.key !== "clicks" || automations.some((a) => a.clicks > 0));

  const sorted = useMemo(() => {
    const sign = sort.dir === "asc" ? 1 : -1;
    const q = query.trim().toLowerCase();
    const { test } = SHOW.find((s) => s.key === show)!;
    // Ties keep the newest first, so equal numbers don't shuffle between clicks.
    return automations
      .filter((a) => test(a) && (!q || [a.name, a.trigger, a.word ?? ""].some((t) => t.toLowerCase().includes(q))))
      .sort((a, b) => {
        const by = sort.key === "createdAt" ? a.createdAt.localeCompare(b.createdAt) : a[sort.key] - b[sort.key];
        return by * sign || b.createdAt.localeCompare(a.createdAt);
      });
  }, [automations, sort, query, show]);

  const lastPage = Math.max(0, Math.ceil(sorted.length / size) - 1);
  const current = Math.min(page, lastPage);
  const slice = sorted.slice(current * size, (current + 1) * size);
  const first = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setPage(0);
  };
  const onSort = first(setSort);

  function changeLayout(next: "grid" | "list") {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_KEY, next);
    } catch {}
  }

  if (automations.length === 0) {
    return (
      <div className="card empty">
        <h2>No automations yet</h2>
        <p className="muted">Pick a reel, write the DM, and everyone who comments gets it.</p>
        <Link href="/automations/new" className="btn btn-primary">
          New automation
        </Link>
      </div>
    );
  }

  return (
    <div className="stack" style={{ gap: 20 }}>
      <div className="toolbar">
        <input type="search" className="search" value={query} placeholder="Search by name or keyword" aria-label="Search automations" onChange={(e) => first(setQuery)(e.target.value)} />
        <div className="segmented" role="group" aria-label="Show">
          {SHOW.map((s) => (
            <button key={s.key} type="button" aria-pressed={show === s.key} onClick={() => first(setShow)(s.key)}>
              {s.label} <span className="muted">{automations.filter(s.test).length}</span>
            </button>
          ))}
        </div>
        <select className="sort-menu" value={sort.key} aria-label="Sort by" onChange={(e) => onSort({ key: e.target.value as SortKey, dir: "desc" })}>
          {columns.map((c) => (
            <option key={c.key} value={c.key}>
              {c.menu}
            </option>
          ))}
        </select>
        <div className="segmented" role="group" aria-label="Layout">
          {(["grid", "list"] as const).map((l) => (
            <button key={l} type="button" aria-pressed={layout === l} aria-label={l === "grid" ? "Grid" : "List"} title={l === "grid" ? "Grid" : "List"} onClick={() => changeLayout(l)}>
              <Icon name={l} />
            </button>
          ))}
        </div>
      </div>

      {slice.length === 0 ? (
        <p className="muted">No automation matches.</p>
      ) : layout === "grid" ? (
        <div className="reels">
          {slice.map((a) => (
            <ReelCard key={a.id} a={a} toggle />
          ))}
        </div>
      ) : (
        <div className="card table-wrap" style={{ paddingBlock: 8 }}>
          <table>
            <thead>
              <tr>
                <th>On</th>
                <th>Automation</th>
                {columns.map((col) => (
                  <SortHeader key={col.key} col={col} sort={sort} onSort={onSort} />
                ))}
              </tr>
            </thead>
            <tbody>
              {slice.map((a) => (
                <tr key={a.id}>
                  <td>
                    <ActiveToggle id={a.id} active={a.active} />
                  </td>
                  <td>
                    <Link href={`/automations/${a.id}`} className="auto-cell">
                      <ReelThumb mediaId={a.mediaId} thumbnail={a.thumbnail} word={a.word} />
                      <span>
                        <strong>{a.name}</strong>
                        <span className="small muted">{[a.trigger, a.where, a.followGate && "Follow first"].filter(Boolean).join(" · ")}</span>
                      </span>
                    </Link>
                  </td>
                  {columns.map((c) => (
                    <td key={c.key} className={c.key === "createdAt" ? "small muted nowrap" : undefined}>
                      {c.key === "createdAt" ? <LocalTime iso={a.createdAt} mode="date" /> : c.key === "followers" && !a.followGate && !a.followers ? "–" : fmt(a[c.key])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Pager total={sorted.length} page={current} size={size} onPage={setPage} onSize={first(setSize)} />
    </div>
  );
}
