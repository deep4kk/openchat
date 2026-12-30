/** Shown the moment one of these pages is opened, while it loads. */
export default function Loading() {
  return (
    <div className="stack" style={{ gap: 24 }} aria-busy="true">
      <span className="skeleton" style={{ width: 200, height: 32 }} />
      <span className="skeleton" style={{ height: 40 }} />
      <div className="reels">
        {Array.from({ length: 10 }, (_, i) => (
          <span className="skeleton" key={i} style={{ aspectRatio: "4 / 5" }} />
        ))}
      </div>
    </div>
  );
}
