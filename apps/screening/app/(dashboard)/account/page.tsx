import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import Link from "next/link";
import { signOut, switchProduct } from "@/app/actions";
import { hasProduct, PRODUCT_URL } from "@smart-tenant/supabase/products";

type UsageRow = {
  id: number;
  property_id: string | null;
  source: "landlord_chat" | "tenant_chat" | "generate_property" | "transcribe";
  provider: "anthropic" | "openai";
  model: string;
  input_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  audio_seconds: number | null;
  cost_usd: number;
  created_at: string;
};

const SOURCE_LABEL: Record<UsageRow["source"], string> = {
  landlord_chat: "Landlord assistant",
  tenant_chat: "Tenant interviews",
  generate_property: "Proposal generation",
  transcribe: "Voice transcription",
};

const SOURCE_COLOR: Record<UsageRow["source"], string> = {
  landlord_chat: "bg-teal-600",
  tenant_chat: "bg-amber-500",
  generate_property: "bg-violet-500",
  transcribe: "bg-sky-500",
};

function fmtUsd(n: number, digits = 4): string {
  if (n === 0) return "$0";
  if (n < 0.01) return `$${n.toFixed(digits)}`;
  return `$${n.toFixed(2)}`;
}

function fmtNum(n: number): string {
  return n.toLocaleString();
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}

import type { User } from "@supabase/supabase-js";

export default async function AccountPage(props: { searchParams?: Promise<{ tab?: string }> | { tab?: string } }) {
  const sp = props.searchParams ? await props.searchParams : {};
  const tab = sp.tab || "profile";

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  return (
    <div className="mx-auto max-w-5xl px-6 py-10 flex flex-col md:flex-row gap-10">
      {/* Sidebar */}
      <aside className="w-full md:w-56 shrink-0">
        <h1 className="mb-4 text-xl font-semibold text-[#1a2e2a]">Settings</h1>
        <nav className="flex flex-col gap-1.5">
          <Link
            href="/account?tab=profile"
            className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${
              tab === "profile" ? "bg-[#1a2e2a]/5 text-[#1a2e2a] font-medium" : "text-[#1a2e2a]/60 hover:bg-[#1a2e2a]/5 hover:text-[#1a2e2a]"
            }`}
          >
            Profile
          </Link>
          <Link
            href="/account?tab=usage"
            className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${
              tab === "usage" ? "bg-[#1a2e2a]/5 text-[#1a2e2a] font-medium" : "text-[#1a2e2a]/60 hover:bg-[#1a2e2a]/5 hover:text-[#1a2e2a]"
            }`}
          >
            Usage & Costs
          </Link>
        </nav>
      </aside>

      {/* Main Content */}
      <div className="flex-1 min-w-0">
        {tab === "profile" && <ProfileTab user={user} />}
        {tab === "usage" && <UsageTab user={user} />}
      </div>
    </div>
  );
}

async function ProfileTab({ user }: { user: User }) {
  const canUsePortal = !!PRODUCT_URL.portal && (await hasProduct(await createClient(), "portal"));
  return (
    <section>
      <div className="mb-8 border-b border-black/8 pb-4">
        <h2 className="text-xl font-semibold text-[#1a2e2a]">Profile</h2>
        <p className="mt-1 text-sm text-[#1a2e2a]/60">Manage your basic account details.</p>
      </div>

      <div className="rounded-xl border border-black/8 bg-white overflow-hidden">
        <div className="border-b border-black/8 px-5 py-4">
          <p className="text-sm font-medium text-[#1a2e2a]">Email Address</p>
          <p className="text-sm text-[#1a2e2a]/60 mt-1">{user.email}</p>
        </div>
        <div className="px-5 py-4">
          <p className="text-sm font-medium text-[#1a2e2a]">Account ID</p>
          <p className="text-sm text-[#1a2e2a]/60 mt-1 font-mono text-xs">{user.id}</p>
        </div>
      </div>
      
      {canUsePortal && (
        <div className="mt-8 rounded-xl border border-black/8 bg-white px-5 py-4">
          <p className="text-sm font-medium text-[#1a2e2a]">Product</p>
          <p className="mt-1 text-sm text-[#1a2e2a]/60">
            You&apos;re using Tenant Screening. Sign-in opens whichever product you used last.
          </p>
          <form action={switchProduct} className="mt-3">
            <input type="hidden" name="to" value="portal" />
            <button type="submit" className="rounded-lg bg-teal-800 px-4 py-2 text-sm font-medium text-white hover:opacity-90">
              Switch to Tenant Portal
            </button>
          </form>
        </div>
      )}

      <div className="mt-8 pt-8 border-t border-black/8">
        <h3 className="text-sm font-semibold text-red-600 mb-2">Danger Zone</h3>
        <p className="text-sm text-[#1a2e2a]/60 mb-4">Sign out of your account on this device.</p>
        <form action={signOut}>
          <button
            type="submit"
            className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm font-medium text-red-600 transition-colors hover:bg-red-100 hover:text-red-700"
          >
            Sign out
          </button>
        </form>
      </div>
    </section>
  );
}

async function UsageTab({ user }: { user: User }) {
  const supabase = await createClient();

  // Current-month window
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);

  // Fetch this-month events for totals + per-source + per-property aggregation
  const { data: monthRowsRaw } = await supabase
    .from("usage_events")
    .select("property_id, source, input_tokens, cache_creation_tokens, cache_read_tokens, output_tokens, audio_seconds, cost_usd")
    .eq("user_id", user.id)
    .gte("created_at", monthStart.toISOString());

  const monthRows = (monthRowsRaw ?? []) as Pick<UsageRow,
    "property_id" | "source" | "input_tokens" | "cache_creation_tokens" |
    "cache_read_tokens" | "output_tokens" | "audio_seconds" | "cost_usd"
  >[];

  // Recent events
  const { data: recentRaw } = await supabase
    .from("usage_events")
    .select("id, property_id, source, provider, model, input_tokens, cache_creation_tokens, cache_read_tokens, output_tokens, audio_seconds, cost_usd, created_at")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false })
    .limit(50);
  const recent = (recentRaw ?? []) as UsageRow[];

  // Properties (for joining property names)
  const { data: propsRaw } = await supabase
    .from("properties")
    .select("id, title")
    .eq("user_id", user.id);
  const propTitle = new Map<string, string>((propsRaw ?? []).map((p) => [p.id, p.title]));

  // Aggregate totals
  const totals = monthRows.reduce(
    (acc, r) => {
      acc.cost += Number(r.cost_usd ?? 0);
      acc.input += r.input_tokens ?? 0;
      acc.cacheWrite += r.cache_creation_tokens ?? 0;
      acc.cacheRead += r.cache_read_tokens ?? 0;
      acc.output += r.output_tokens ?? 0;
      acc.audioSec += Number(r.audio_seconds ?? 0);
      return acc;
    },
    { cost: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, audioSec: 0 },
  );

  // Source breakdown (cost)
  const sourceTotals: Record<UsageRow["source"], number> = {
    landlord_chat: 0,
    tenant_chat: 0,
    generate_property: 0,
    transcribe: 0,
  };
  for (const r of monthRows) sourceTotals[r.source] += Number(r.cost_usd ?? 0);

  const totalSourceCost = Object.values(sourceTotals).reduce((a, b) => a + b, 0);

  // Per-property aggregation
  const perProperty = new Map<string, { landlord: number; tenant: number; generate: number; voice: number; total: number }>();
  for (const r of monthRows) {
    const key = r.property_id ?? "—";
    const e = perProperty.get(key) ?? { landlord: 0, tenant: 0, generate: 0, voice: 0, total: 0 };
    const c = Number(r.cost_usd ?? 0);
    if (r.source === "landlord_chat") e.landlord += c;
    else if (r.source === "tenant_chat") e.tenant += c;
    else if (r.source === "generate_property") e.generate += c;
    else if (r.source === "transcribe") e.voice += c;
    e.total += c;
    perProperty.set(key, e);
  }
  const perPropertyRows = [...perProperty.entries()]
    .sort((a, b) => b[1].total - a[1].total);

  const monthLabel = monthStart.toLocaleString(undefined, { month: "long", year: "numeric" });

  return (
    <section>
      <div className="mb-8 border-b border-black/8 pb-4 flex items-baseline justify-between">
        <div>
          <h2 className="text-xl font-semibold text-[#1a2e2a]">Usage & Costs</h2>
          <p className="mt-1 text-sm text-[#1a2e2a]/60">Track your platform usage and token consumption.</p>
        </div>
        <span className="text-sm text-[#1a2e2a]/55">{monthLabel}</span>
      </div>

      {/* Hero totals */}
      <section className="mb-8 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Total this month" value={fmtUsd(totals.cost)} primary />
        <Stat label="Input tokens" value={fmtNum(totals.input)} />
        <Stat label="Cached (read)" value={fmtNum(totals.cacheRead)} />
        <Stat label="Output tokens" value={fmtNum(totals.output)} />
      </section>

      {/* Source breakdown */}
      <section className="mb-8 rounded-xl border border-black/8 bg-white p-5">
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[#1a2e2a]/55">By source</h2>
        {totalSourceCost === 0 ? (
          <p className="text-sm text-[#1a2e2a]/45">No usage recorded this month.</p>
        ) : (
          <>
            <div className="mb-3 flex h-3 overflow-hidden rounded-full bg-black/5">
              {(Object.keys(sourceTotals) as UsageRow["source"][]).map((src) => {
                const pct = (sourceTotals[src] / totalSourceCost) * 100;
                if (pct === 0) return null;
                return <div key={src} className={SOURCE_COLOR[src]} style={{ width: `${pct}%` }} title={`${SOURCE_LABEL[src]}: ${fmtUsd(sourceTotals[src])}`} />;
              })}
            </div>
            <div className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2 md:grid-cols-4">
              {(Object.keys(sourceTotals) as UsageRow["source"][]).map((src) => (
                <div key={src} className="flex items-center gap-2">
                  <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${SOURCE_COLOR[src]}`} />
                  <span className="truncate text-[#1a2e2a]/70">{SOURCE_LABEL[src]}</span>
                  <span className="ml-auto shrink-0 rounded-full bg-[#1a2e2a]/[0.06] px-2 py-0.5 text-xs font-medium tabular-nums text-[#1a2e2a]">
                    {fmtUsd(sourceTotals[src])}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
      </section>

      {/* Per-property */}
      <section className="mb-8 rounded-xl border border-black/8 bg-white p-5">
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[#1a2e2a]/55">By property</h2>
        {perPropertyRows.length === 0 ? (
          <p className="text-sm text-[#1a2e2a]/45">No property usage yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-[#1a2e2a]/45">
                <th className="py-1.5 font-normal">Property</th>
                <th className="py-1.5 text-right font-normal">Landlord</th>
                <th className="py-1.5 text-right font-normal">Tenants</th>
                <th className="py-1.5 text-right font-normal">Gen</th>
                <th className="py-1.5 text-right font-normal">Voice</th>
                <th className="py-1.5 text-right font-normal">Total</th>
              </tr>
            </thead>
            <tbody>
              {perPropertyRows.map(([propId, t]) => {
                const name = propId === "—" ? "(no property)" : (propTitle.get(propId) ?? `property ${propId.slice(0, 8)}…`);
                const linkable = propId !== "—" && propTitle.has(propId);
                return (
                  <tr key={propId} className="border-t border-black/5">
                    <td className="py-2 pr-3 text-[#1a2e2a]/80">
                      {linkable ? (
                        <Link href={`/property/${propId}`} className="hover:text-teal-700 hover:underline">
                          {name}
                        </Link>
                      ) : (
                        <span className="text-[#1a2e2a]/50">{name}</span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums text-[#1a2e2a]/70">{fmtUsd(t.landlord)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-[#1a2e2a]/70">{fmtUsd(t.tenant)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-[#1a2e2a]/70">{fmtUsd(t.generate)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-[#1a2e2a]/70">{fmtUsd(t.voice)}</td>
                    <td className="py-2 text-right font-medium tabular-nums text-[#1a2e2a]">{fmtUsd(t.total)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {/* Recent events */}
      <section className="rounded-xl border border-black/8 bg-white p-5">
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-[#1a2e2a]/55">Recent events</h2>
        {recent.length === 0 ? (
          <p className="text-sm text-[#1a2e2a]/45">No events recorded yet.</p>
        ) : (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left uppercase tracking-wider text-[#1a2e2a]/45">
                <th className="py-1.5 font-normal">When</th>
                <th className="py-1.5 font-normal">Source</th>
                <th className="py-1.5 font-normal">Property</th>
                <th className="py-1.5 font-normal">Model</th>
                <th className="py-1.5 text-right font-normal">Input</th>
                <th className="py-1.5 text-right font-normal">Cache R/W</th>
                <th className="py-1.5 text-right font-normal">Output</th>
                <th className="py-1.5 text-right font-normal">Audio</th>
                <th className="py-1.5 text-right font-normal">Cost</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((r) => (
                <tr key={r.id} className="border-t border-black/5">
                  <td className="py-1.5 pr-3 text-[#1a2e2a]/55">{fmtDate(r.created_at)}</td>
                  <td className="py-1.5 pr-3">
                    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${SOURCE_COLOR[r.source]}`} />
                      <span className="text-[#1a2e2a]/70">{SOURCE_LABEL[r.source]}</span>
                    </span>
                  </td>
                  <td className="py-1.5 pr-3 text-[#1a2e2a]/55">
                    {r.property_id ? (propTitle.get(r.property_id) ?? `${r.property_id.slice(0, 8)}…`) : "—"}
                  </td>
                  <td className="py-1.5 pr-3 text-[#1a2e2a]/65 text-xs truncate max-w-[120px]" title={r.model}>
                    {r.model?.replace("claude-", "") || "—"}
                  </td>
                  <td className="py-1.5 pr-3 text-right tabular-nums text-[#1a2e2a]/65">{fmtNum(r.input_tokens)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums text-[#1a2e2a]/65">{fmtNum(r.cache_read_tokens)}/{fmtNum(r.cache_creation_tokens)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums text-[#1a2e2a]/65">{fmtNum(r.output_tokens)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums text-[#1a2e2a]/65">{r.audio_seconds ? `${Number(r.audio_seconds).toFixed(1)}s` : "—"}</td>
                  <td className="py-1.5 text-right font-medium tabular-nums text-[#1a2e2a]">{fmtUsd(r.cost_usd, 5)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="mt-3 text-[11px] text-[#1a2e2a]/35">
          Showing the most recent {recent.length} of all events. Costs derived from the list prices in lib/pricing.ts at the time of each call, plus Whisper-1 ($0.006/min).
        </p>
      </section>
    </section>
  );
}

function Stat({ label, value, primary }: { label: string; value: string; primary?: boolean }) {
  return (
    <div className={`rounded-xl border p-4 ${primary ? "border-teal-700/30 bg-teal-50/40" : "border-black/8 bg-white"}`}>
      <p className="text-xs uppercase tracking-wider text-[#1a2e2a]/55">{label}</p>
      <p className={`mt-1 text-2xl font-semibold tabular-nums ${primary ? "text-teal-800" : "text-[#1a2e2a]"}`}>{value}</p>
    </div>
  );
}
