/** The wordmark. Drawn in CSS, so it's sharp at any size. */
export function Brand({ large }: { large?: boolean }) {
  return (
    <span className={large ? "brand brand-lg" : "brand"} role="img" aria-label="ReplyHUB">
      <span aria-hidden>Reply</span>
      <b aria-hidden>HUB</b>
    </span>
  );
}
