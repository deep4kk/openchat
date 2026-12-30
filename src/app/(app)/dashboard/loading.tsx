/** Shown the moment the page is opened, while its numbers load. */
export default function Loading() {
  return (
    <div className="stack" style={{ gap: 24 }} aria-busy="true">
      <span className="skeleton" style={{ width: 140, height: 32 }} />
      <div className="home-top">
        <span className="skeleton" style={{ height: 360 }} />
        <span className="skeleton" style={{ height: 360 }} />
      </div>
      <span className="skeleton" style={{ height: 320 }} />
    </div>
  );
}
