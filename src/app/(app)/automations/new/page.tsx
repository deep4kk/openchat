import { requireAccount } from "@/lib/session";
import { defaults } from "@/lib/automation-schema";
import Link from "next/link";
import { Icon } from "@/components/Icons";
import { AutomationForm } from "@/components/AutomationForm";

export default async function NewAutomation() {
  const account = await requireAccount();
  return (
    <>
      <Link href="/automations" className="back">
        <Icon name="back" size={16} />
        Automations
      </Link>
      <h1>New automation</h1>
      <AutomationForm initial={defaults} username={account.username} />
    </>
  );
}
