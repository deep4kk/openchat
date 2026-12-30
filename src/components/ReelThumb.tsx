"use client";

import { useEffect, useState } from "react";
import { Picture } from "./Picture";

let request: Promise<Record<string, string>> | null = null;
/** One request per visit, shared by every thumbnail on the page. */
async function ask(): Promise<Record<string, string>> {
  const res = await fetch("/api/media/thumbnails").catch(() => null);
  return res?.ok ? res.json().catch(() => ({})) : {};
}
const load = () => (request ??= ask());

/** A reel's cover, with a fresh link from Instagram; its keyword on a plain tile until (or unless) there is one. */
export function ReelThumb({ mediaId, thumbnail, word }: { mediaId: string | null; thumbnail: string | null; word: string | null }) {
  const [src, setSrc] = useState(thumbnail);
  useEffect(() => {
    if (!mediaId) return;
    let gone = false;
    void load().then((urls) => !gone && urls[mediaId] && setSrc(urls[mediaId]));
    return () => {
      gone = true;
    };
  }, [mediaId]);
  return (
    <Picture src={src} className="thumb">
      <span className="thumb-word">{word ?? "Reel"}</span>
    </Picture>
  );
}
