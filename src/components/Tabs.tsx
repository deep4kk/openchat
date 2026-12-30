"use client";

import { useState } from "react";

/** Sections of one page. All stay mounted, so nothing typed is lost when switching. */
export function Tabs({ tabs }: { tabs: { key: string; label: string; content: React.ReactNode }[] }) {
  const [open, setOpen] = useState(tabs[0].key);
  return (
    <>
      <div className="tabs" role="tablist">
        {tabs.map((t) => (
          <button key={t.key} type="button" role="tab" id={`tab-${t.key}`} aria-controls={`panel-${t.key}`} aria-selected={open === t.key} className="tab" onClick={() => setOpen(t.key)}>
            {t.label}
          </button>
        ))}
      </div>
      {tabs.map((t) => (
        <div key={t.key} role="tabpanel" id={`panel-${t.key}`} aria-labelledby={`tab-${t.key}`} hidden={open !== t.key}>
          {t.content}
        </div>
      ))}
    </>
  );
}
