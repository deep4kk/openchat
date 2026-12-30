import Link from "next/link";
import { Suspense } from "react";
import { getAccount } from "@/lib/session";
import { Brand } from "./Brand";
import { Icon } from "./Icons";
import { NavLinks } from "./NavLinks";
import { Picture } from "./Picture";

/** Everything behind the login: menu on the left (at the bottom on phones), the page next to it. */
export function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="shell">
      <aside className="side">
        <Link href="/dashboard" className="brand-link">
          <Brand />
        </Link>
        <Link href="/automations/new" className="btn btn-primary side-new">
          <Icon name="plus" size={16} />
          New automation
        </Link>
        <NavLinks />
        <div className="side-foot">
          <Suspense fallback={<span className="skeleton" style={{ height: 40 }} />}>
            <AccountRow />
          </Suspense>
        </div>
      </aside>
      <main className="page">{children}</main>
    </div>
  );
}

async function AccountRow() {
  const account = await getAccount();
  if (!account) return null;
  const connected = account.status !== "RECONNECT";
  return (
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
      <form action="/api/auth/logout" method="post">
        <button className="icon-btn" aria-label="Log out" title="Log out">
          <Icon name="logout" />
        </button>
      </form>
    </div>
  );
}
