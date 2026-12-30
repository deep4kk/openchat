import Link from "next/link";
import { redirect } from "next/navigation";
import { requireAccount, sessionAccountId } from "@/lib/session";
import { automationCards } from "@/lib/stats";
import { AutomationsView } from "@/components/AutomationsView";
import { ReconnectBanner } from "@/components/ReconnectBanner";

export const dynamic = "force-dynamic";
export const metadata = { title: "Automations · ReplyHUB" };

export default async function Automations() {
  const accountId = await sessionAccountId();
  if (!accountId) redirect("/");
  const [account, cards] = await Promise.all([requireAccount(), automationCards(accountId)]);
  return (
    <>
      <header className="page-head">
        <h1>Automations</h1>
        <div className="row">
          <Link href="/automations/import" className="btn">
            Import CSV
          </Link>
          <Link href="/automations/new" className="btn btn-primary phone-only">
            New automation
          </Link>
        </div>
      </header>
      <ReconnectBanner account={account} />
      <AutomationsView automations={cards} />
    </>
  );
}
