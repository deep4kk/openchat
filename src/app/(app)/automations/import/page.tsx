import { requireAccount } from "@/lib/session";
import { defaults } from "@/lib/automation-schema";
import Link from "next/link";
import { Icon } from "@/components/Icons";
import { ImportForm } from "@/components/ImportForm";

export const metadata = { title: "Import automations" };

export default async function ImportAutomations() {
  const account = await requireAccount();
  return (
    <>
      <Link href="/automations" className="back">
        <Icon name="back" size={16} />
        Automations
      </Link>
      <h1>Import automations</h1>
      <ImportForm
        username={account.username}
        initial={{
          triggerType: "ANY_COMMENT",
          keywords: [],
          publicReplyEnabled: defaults.publicReplyEnabled,
          publicReplies: defaults.publicReplies,
          openingMessage: defaults.openingMessage,
          openingButton: defaults.openingButton,
          askToFollow: true,
          followMessage: defaults.followMessage,
          followVisitLabel: defaults.followVisitLabel,
          followConfirmLabel: defaults.followConfirmLabel,
          followMaxAttempts: defaults.followMaxAttempts,
          followOnFail: defaults.followOnFail,
        }}
      />
    </>
  );
}
