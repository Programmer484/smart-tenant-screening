"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

/** Reads ?next= from the URL; only same-origin relative paths are allowed. */
function readNext(): string {
  const raw = new URLSearchParams(window.location.search).get("next") ?? "";
  return /^\/(?![\/\\])/.test(raw) ? raw : "/";
}

const inputClass =
  "w-full rounded-lg border border-black/10 bg-white px-4 py-2.5 text-sm text-[#1a2e2a] placeholder:text-[#1a2e2a]/40 focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/20";

export default function LoginPage() {
  const router = useRouter();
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
    router.push(readNext());
    router.refresh();
  }

  async function handleMagicLink() {
    if (!email.trim() || loading) return;
    setLoading(true);
    setError(null);

    const next = readNext();
    const { error } = await createClient().auth.signInWithOtp({
      email: email.trim(),
      options: {
        emailRedirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`,
      },
    });
    if (error) { setError(error.message); setLoading(false); return; }
    setLinkSent(true);
    setLoading(false);
  }

  if (linkSent) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#f7f9f8] px-4">
        <div className="w-full max-w-sm rounded-xl border border-teal-200 bg-teal-50 p-6">
          <p className="text-sm font-medium text-teal-800">Check your inbox</p>
          <p className="mt-1 text-sm text-teal-700">
            We sent a sign-in link to <strong>{email}</strong>. Click it to finish signing in.
          </p>
          <button type="button"
            onClick={() => { setLinkSent(false); setError(null); }}
            className="mt-4 text-sm font-medium text-teal-700 hover:underline">
            ← Back to sign in
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f7f9f8] px-4">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-teal-800 text-white">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
              <rect x="1" y="6" width="14" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
              <path d="M4 6V4.5a4 4 0 0 1 8 0V6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              <rect x="6.25" y="9.5" width="3.5" height="2.5" rx="0.75" fill="currentColor" />
            </svg>
          </div>
          <span className="text-sm font-semibold text-[#1a2e2a]">Tenant Portal</span>
        </div>

        <form onSubmit={handlePasswordSubmit} className="space-y-4">
          <h1 className="text-xl font-semibold text-[#1a2e2a]">Sign in</h1>

          <div>
            <label htmlFor="email" className="sr-only">Email</label>
            <input id="email" type="email" required placeholder="you@example.com" value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={inputClass} />
          </div>
          <div>
            <label htmlFor="password" className="sr-only">Password</label>
            <input id="password" type="password" required placeholder="Password" value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={inputClass} />
          </div>

          {noAccess && (
            <p className="text-xs text-red-600">
              This account isn&apos;t enrolled in the Tenant Portal. Ask your property manager for an invitation.
            </p>
          )}
          {error && <p className="text-xs text-red-600">{error}</p>}

          <button type="submit" disabled={loading || !email.trim() || !password}
            className="w-full rounded-lg bg-teal-800 py-2.5 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50">
            {loading ? "Loading…" : "Sign in"}
          </button>

          <div className="flex items-center gap-3 text-xs text-[#1a2e2a]/40">
            <span className="h-px flex-1 bg-black/10" />
            or
            <span className="h-px flex-1 bg-black/10" />
          </div>

          <button type="button" onClick={handleMagicLink} disabled={loading || !email.trim()}
            className="w-full rounded-lg border border-teal-800/20 bg-white py-2.5 text-sm font-medium text-teal-800 transition-opacity hover:opacity-90 disabled:opacity-50">
            Email me a sign-in link
          </button>
        </form>
      </div>
    </div>
  );
}
