import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAccount, LOGIN_ERROR_COOKIE } from "@/lib/session";
import { missingWebEnv } from "@/lib/env";
import { Brand } from "@/components/Brand";
import { DmPreview } from "@/components/DmPreview";
import { defaults } from "@/lib/automation-schema";

export const dynamic = "force-dynamic";

export default async function Home({ searchParams }: { searchParams: Promise<{ error?: string; deleted?: string }> }) {
  const missing = missingWebEnv();
  if (missing.length) return <SetupChecklist missing={missing} />;

  if (await getAccount()) redirect("/dashboard");
  const { error: failed, deleted } = await searchParams;
  const error = failed ? ((await cookies()).get(LOGIN_ERROR_COOKIE)?.value ?? "Instagram login failed. Try again.") : null;
  const appUrl = process.env.APP_URL ?? "";
  const sqliteOnVercel = Boolean(process.env.VERCEL) && !/^postgres(ql)?:\/\//.test(process.env.DATABASE_URL ?? "");

  return (
    <main className="login">
      <div className="login-text">
      <Brand large />
      <h1>Sends people who comment on Instagram the link they asked for</h1>
      {error && <div className="banner-error">{error}</div>}
      {deleted && <div className="banner-ok">Your account was disconnected and all its data deleted.</div>}
      {!appUrl.startsWith("https://") && (
        <div className="banner-warn">
          APP_URL is not https. Instagram login and webhooks need a public https URL. See docs/SETUP.md, step 4.
        </div>
      )}
      {sqliteOnVercel && (
        <div className="banner-error">
          DATABASE_URL is a local file, which Vercel can&apos;t keep. Use the PostgreSQL URL from Render. See{" "}
          <a href="/docs#env">Run your own copy</a>.
        </div>
      )}
      <div>
        <a className="btn btn-primary" href="/api/auth/instagram">
          Owner log in
        </a>
      </div>
      <p className="small muted">
        A private tool for its owner&apos;s own accounts. Logging in happens on instagram.com; no password is ever entered here.
        Not affiliated with Instagram or Meta.
      </p>
      </div>
      <DmPreview v={{ ...defaults, triggerType: "KEYWORDS", keywords: ["LINK"] }} username="yourname" />
    </main>
  );
}

function SetupChecklist({ missing }: { missing: string[] }) {
  return (
    <main className="hero">
      <Brand large />
      <h1>Almost there</h1>
      <p className="muted">
        These settings are empty, or too short for <code>SESSION_SECRET</code> and <code>TOKEN_ENCRYPTION_KEY</code> (32+
        characters; <code>openssl rand -hex 32</code> makes one). Locally, fill them in <code>.env</code> (see <code>docs/SETUP.md</code>) and restart. On
        Vercel or Render, add them as environment variables and redeploy (see <a href="/docs">Run your own copy</a>).{" "}
        <code>ALLOWED_IG_USERNAMES</code> is your Instagram username: only the accounts listed there can log in.
      </p>
      <ul>
        {missing.map((m) => (
          <li key={m}>
            <code>{m}</code>
          </li>
        ))}
      </ul>
    </main>
  );
}
