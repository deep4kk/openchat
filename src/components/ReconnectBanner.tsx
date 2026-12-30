import type { Account } from "@prisma/client";

export function ReconnectBanner({ account }: { account: Account }) {
  if (account.status !== "RECONNECT") return null;
  return (
    <div className="banner-warn">
      Instagram stopped accepting this login (expired or removed), so nothing is being sent. Queued comments are kept for up
      to 7 days. <a href="/api/auth/instagram">Reconnect Instagram</a>
    </div>
  );
}
