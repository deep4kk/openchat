import Link from "next/link";
import { requireAccount } from "@/lib/session";
import { DeleteAccountButton } from "@/components/DeleteAccountButton";
import { LocalTime } from "@/components/LocalTime";
import { Picture } from "@/components/Picture";
import { ReconnectBanner } from "@/components/ReconnectBanner";

export const metadata = { title: "Settings · ReplyHUB" };

export default async function Settings() {
  const account = await requireAccount();
  const connected = account.status !== "RECONNECT";
  return (
    <div className="narrow">
      <header className="page-head">
        <h1>Settings</h1>
      </header>
      <ReconnectBanner account={account} />

      <section className="card stack">
        <h2>Instagram account</h2>
        <div className="section-title">
          <div className="account">
            <Picture src={account.profilePicture} className="avatar">
              {account.username.charAt(0).toUpperCase()}
            </Picture>
            <div className="account-name">
              <strong>{account.username}</strong>
              <span className="status" data-tone={connected ? "ok" : "warn"}>
                {connected ? "Connected" : "Needs login"}
              </span>
            </div>
          </div>
          <a href="/api/auth/instagram" className="btn">
            Reconnect
          </a>
        </div>
        {connected && (
          <p className="small muted" style={{ margin: 0 }}>
            Login valid until <LocalTime iso={account.tokenExpiresAt.toISOString()} mode="date" />. It renews by itself while the
            account is in use.
          </p>
        )}
        <p className="small muted" style={{ margin: 0 }}>
          To manage another account, log out and log in with that one. This one keeps running.
        </p>
      </section>

      <section className="card stack">
        <h2>Your data</h2>
        <p className="small muted" style={{ margin: 0 }}>
          Disconnecting removes your Instagram login, all automations and the activity log from this app. This cannot be undone.
        </p>
        <DeleteAccountButton />
      </section>

      <p className="small muted links">
        <Link href="/privacy">Privacy policy</Link>
        <Link href="/terms">Terms of service</Link>
        <Link href="/data-deletion">Data deletion</Link>
        <Link href="/docs">Run your own copy</Link>
      </p>
    </div>
  );
}
