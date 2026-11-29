"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { button, Card, cx, Field, inputClass, linkClass, Notice } from "../ui";

/** Reads ?next= from the URL; only same-origin relative paths are allowed. */
function readNext(): string {
  const raw = new URLSearchParams(window.location.search).get("next") ?? "";
  return /^\/(?![\/\\])/.test(raw) ? raw : "/";
}

export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [noAccess, setNoAccess] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reads the URL once after hydration
    setNoAccess(new URLSearchParams(window.location.search).get("error") === "no_access");
  }, []);
  const [linkSent, setLinkSent] = useState(false);
  const [sendingLink, setSendingLink] = useState(false);

  async function handlePasswordSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password || loading) return;
    setLoading(true);
    setError(null);

    const { data, error } = await createClient().auth.signInWithPassword({
      email: email.trim(),
      password,
    });
    if (error) { setError(error.message); setLoading(false); return; }
    const screening = process.env.NEXT_PUBLIC_SCREENING_URL;
    if (screening && readNext() === "/" && data.user?.user_metadata?.last_product === "screening") {
      window.location.href = screening;
      return;
    }
    // Full page load: push()+refresh() races and can leave the login page stuck.
    window.location.assign(readNext());
  }

  async function handleMagicLink() {
    if (!email.trim() || loading) return;
    setLoading(true);
    setSendingLink(true);
    setError(null);

    const next = readNext();
    const { error } = await createClient().auth.signInWithOtp({
      email: email.trim(),
      options: {
        emailRedirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`,
      },
    });
    setSendingLink(false);
    if (error) { setError(error.message); setLoading(false); return; }
    setLinkSent(true);
    setLoading(false);
  }

  return (
    <main className="flex justify-center px-4 py-16">
      <div className="w-full max-w-sm space-y-4">
        <Card>
          {linkSent ? (
            <div className="space-y-3">
              <Notice tone="teal" title="Check your inbox">
                We sent a sign-in link to <strong>{email}</strong>. Click it to finish signing in.
              </Notice>
              <button type="button" className={linkClass}
                onClick={() => { setLinkSent(false); setError(null); }}>
                Use a different email
              </button>
            </div>
          ) : (
            <>
              <h1 className="text-xl font-semibold tracking-tight">Sign in to Tenant Portal</h1>
              <p className="mt-1 text-sm text-ink/60">Residents, managers and owners all sign in here.</p>

              <form onSubmit={handlePasswordSubmit} className="mt-5 space-y-4">
                <Field label="Email">
                  <input type="email" required autoComplete="email" placeholder="you@example.com" value={email}
                    onChange={(e) => setEmail(e.target.value)} className={inputClass} />
                </Field>
                <Field label="Password">
                  <input type="password" required autoComplete="current-password" value={password}
                    onChange={(e) => setPassword(e.target.value)} className={inputClass} />
                </Field>

                {noAccess && (
                  <Notice tone="red">
                    This account isn&apos;t enrolled in the Tenant Portal. Ask your property manager for an invitation.
                  </Notice>
                )}
                {error && <Notice tone="red">{error}</Notice>}

                <button type="submit" disabled={loading || !email.trim() || !password}
                  className={cx(button.primary, "w-full")}>
                  {loading ? "Signing in…" : "Sign in"}
                </button>
              </form>

              <div className="my-5 flex items-center gap-3 text-xs text-ink/40">
                <span className="h-px flex-1 bg-black/10" />
                or
                <span className="h-px flex-1 bg-black/10" />
              </div>

              <button type="button" onClick={handleMagicLink} disabled={loading || !email.trim()}
                className={cx(button.secondary, "w-full")}>
                {sendingLink ? "Sending…" : "Email me a sign-in link"}
              </button>
              <p className="mt-2 text-xs text-ink/60">No password? We&apos;ll email you a link. Use this if you were invited.</p>
            </>
          )}
        </Card>
      </div>
    </main>
  );
}
