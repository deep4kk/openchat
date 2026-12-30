"use client";

import { useEffect, useRef, useState } from "react";

/** An image that shows `children` instead when there is no link or it no longer works. */
export function Picture({ src, className, children }: { src: string | null; className: string; children: React.ReactNode }) {
  const [broken, setBroken] = useState<string | null>(null);
  const ref = useRef<HTMLImageElement>(null);
  // It may have failed before React was there to hear about it.
  useEffect(() => {
    const img = ref.current;
    if (img?.complete && img.naturalWidth === 0) setBroken(src);
  }, [src]);
  if (!src || broken === src) return <span className={className}>{children}</span>;
  return <img ref={ref} className={className} src={src} alt="" onError={() => setBroken(src)} />;
}
