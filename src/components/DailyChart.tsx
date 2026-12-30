"use client";

import { useEffect, useState } from "react";
import type { Hour } from "@/lib/stats";

const RANGES = [7, 14, 30];
const HEIGHT = 200;
type Day = { date: Date; runs: number; links: number; followers: number };

/** The last `days` calendar days, in the viewer's timezone once in the browser and in UTC while server-rendering. */
function toDays(hours: Hour[], days: number, now: number, local: boolean): Day[] {
  const start = (ms: number) => {
    const d = new Date(ms);
    return local ? new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() : Math.floor(ms / 864e5) * 864e5;
  };
  const list = new Map<number, Day>();
  for (let i = days - 1; i >= 0; i--) {
    // Noon, so a clock change can't skip or repeat a day.
    const day = start(start(now) + 432e5 - i * 864e5);
    list.set(day, { date: new Date(day), runs: 0, links: 0, followers: 0 });
  }
  for (const [ms, runs, links, followers] of hours) {
    const day = list.get(start(ms));
    if (day) {
      day.runs += runs;
      day.links += links;
      day.followers += followers;
    }
  }
  return [...list.values()];
}

/** A round number that fits above the tallest bar, and its half. */
function scale(max: number) {
  const target = Math.max(4, max);
  const power = 10 ** Math.floor(Math.log10(target));
  const top = [1, 2, 3, 4, 6, 8, 10].map((m) => m * power).find((n) => n >= target)!;
  return [top, top / 2, 0];
}

const fmt = (n: number) => n.toLocaleString("en-US");

/** Comments per day, with the part that ended in a sent link in the accent. */
export function DailyChart({ hours, now }: { hours: Hour[]; now: number }) {
  const [range, setRange] = useState(14);
  const [hover, setHover] = useState<number | null>(null);
  const [local, setLocal] = useState(false);
  useEffect(() => setLocal(true), []);

  const days = toDays(hours, range, now, local);
  const sum = (key: "runs" | "links" | "followers") => days.reduce((n, d) => n + d[key], 0);
  const ticks = scale(Math.max(...days.map((d) => d.runs)));
  const label = (d: Date, long = false) =>
    d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(long ? { weekday: "short" } : {}), ...(local ? {} : { timeZone: "UTC" }) });
  const every = range === 30 ? 7 : range === 14 ? 3 : 1;
  const shown = hover === null ? null : days[hover];

  return (
    <section className="card chart">
      <div className="chart-head">
        <h2>Links sent</h2>
        <div className="segmented" role="group" aria-label="Period">
          {RANGES.map((r) => (
            <button key={r} type="button" aria-pressed={range === r} onClick={() => (setRange(r), setHover(null))}>
              {r} days
            </button>
          ))}
        </div>
      </div>
      <div className="chart-figures">
        <strong className="hero-n">{fmt(sum("links"))}</strong>
        <ul className="legend">
          <li>
            <i style={{ background: "var(--accent)" }} />
            Got the link <b>{fmt(sum("links"))}</b>
          </li>
          <li>
            <i style={{ background: "var(--bar)" }} />
            No link yet <b>{fmt(sum("runs") - sum("links"))}</b>
          </li>
          <li>
            New followers <b>{fmt(sum("followers"))}</b>
          </li>
        </ul>
      </div>

      <div className="plot" style={{ height: HEIGHT }} onPointerLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <div key={t} className="gridline" style={{ bottom: `${(t / ticks[0]) * 100}%` }}>
            <span>{fmt(t)}</span>
          </div>
        ))}
        <div className="bars">
          {days.map((d, i) => (
            <button
              key={i}
              type="button"
              className="bar"
              data-dim={hover !== null && hover !== i}
              aria-label={`${label(d.date, true)}: ${d.runs} comments, ${d.links} got the link, ${d.followers} new followers`}
              onPointerEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
            >
              <span className="bar-rest" style={{ height: `${((d.runs - d.links) / ticks[0]) * 100}%` }} />
              <span className="bar-links" data-top={d.runs === d.links} style={{ height: `${(d.links / ticks[0]) * 100}%` }} />
            </button>
          ))}
        </div>
        {shown && (
          <div className="tip" data-flip={hover! > days.length * 0.6} style={{ left: `${((hover! + 0.5) / days.length) * 100}%` }}>
            <span className="muted">{label(shown.date, true)}</span>
            <span>
              <b>{fmt(shown.links)}</b> got the link
            </span>
            <span>
              <b>{fmt(shown.runs)}</b> comments
            </span>
            <span>
              <b>{fmt(shown.followers)}</b> new followers
            </span>
          </div>
        )}
      </div>
      <div className="ticks" aria-hidden>
        {days.map((d, i) => (
          <span key={i}>{(days.length - 1 - i) % every === 0 && <span>{label(d.date)}</span>}</span>
        ))}
      </div>
    </section>
  );
}
