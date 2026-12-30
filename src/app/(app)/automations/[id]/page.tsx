import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { requireAccount } from "@/lib/session";
import { parseAutomation } from "@/lib/automation-schema";
import Link from "next/link";
import { Icon } from "@/components/Icons";
import { Tabs } from "@/components/Tabs";
import { AutomationForm } from "@/components/AutomationForm";
import { SendLinkPanel } from "@/components/SendLinkPanel";
import { RunsTable } from "@/components/RunsTable";

export const dynamic = "force-dynamic";

export default async function EditAutomation({ params }: { params: Promise<{ id: string }> }) {
  const account = await requireAccount();
  const { id } = await params;
  const [row, runs] = await Promise.all([
    db.automation.findFirst({ where: { id, accountId: account.id } }),
    db.run.findMany({ where: { automationId: id, accountId: account.id }, orderBy: { createdAt: "desc" }, take: 50 }),
  ]);
  if (!row) notFound();

  const a = parseAutomation(row);

  const setup = (
    <AutomationForm
      id={a.id}
      username={account.username}
      initial={{
        name: a.name,
        active: a.active,
        mediaScope: a.mediaScope as "SPECIFIC_MEDIA" | "ALL_MEDIA",
        mediaIds: a.mediaIds,
        mediaPreview: a.mediaPreview,
        triggerType: a.triggerType as "KEYWORDS" | "ANY_COMMENT",
        keywords: a.keywords,
        publicReplyEnabled: a.publicReplyEnabled,
        publicReplies: a.publicReplies,
        openingMessage: a.openingMessage,
        openingButton: a.openingButton,
        askToFollow: a.askToFollow,
        followMessage: a.followMessage,
        followVisitLabel: a.followVisitLabel,
        followConfirmLabel: a.followConfirmLabel,
        followMaxAttempts: a.followMaxAttempts,
        followOnFail: a.followOnFail as "SEND_ANYWAY" | "STOP",
        linkMessage: a.linkMessage,
        linkUrl: a.linkUrl,
        linkButtonLabel: a.linkButtonLabel,
        oncePerUser: a.oncePerUser,
        replyDelaySeconds: a.replyDelaySeconds,
      }}
    />
  );

  return (
    <>
      <Link href="/automations" className="back">
        <Icon name="back" size={16} />
        Automations
      </Link>
      <h1>Edit automation</h1>
      <Tabs
        tabs={[
          { key: "setup", label: "Setup", content: setup },
          ...(a.mediaScope === "SPECIFIC_MEDIA"
            ? [
                {
                  key: "send",
                  label: "Send a link",
                  content: <SendLinkPanel id={a.id} linkUrl={a.linkUrl} askToFollow={a.askToFollow} oncePerUser={a.oncePerUser} />,
                },
              ]
            : []),
          {
            key: "activity",
            label: "Activity",
            content: (
              <section className="card">
                <RunsTable runs={runs} />
              </section>
            ),
          },
        ]}
      />
    </>
  );
}
