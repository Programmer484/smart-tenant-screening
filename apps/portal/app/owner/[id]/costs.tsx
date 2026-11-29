import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { isModel, MODELS, usd } from "@/lib/models.ts";
import { Badge, Card, EmptyState, linkClass, timeAgo } from "../../ui";

type Row = {
  model: string; input_tokens: number; cached_input_tokens: number; output_tokens: number;
  cost_usd: number; ok: boolean; created_at: string; issue_id: string | null; issues: { title: string } | null;
};

/** What the assistant has cost for this property. Owners only (RLS). */
export default async function Costs({ id }: { id: string }) {
  const db = (await createClient()).schema("portal");
  // ponytail: loads every call for the property; aggregate in SQL once a property has many thousands.
  const { data } = await db.from("ai_usage")
    .select("model, input_tokens, cached_input_tokens, output_tokens, cost_usd, ok, created_at, issue_id, issues(title)")
    .eq("property_id", id).order("created_at", { ascending: false });
  const rows = (data ?? []) as unknown as Row[];
  if (!rows.length) {
    return <EmptyState title="No assistant usage yet" body="Each assistant reply is recorded here with its token count and cost." />;
  }

  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const sum = (rs: Row[]) => rs.reduce((t, r) => t + Number(r.cost_usd), 0);
  const thisMonth = rows.filter((r) => +new Date(r.created_at) >= monthStart);
  const last30 = rows.filter((r) => +new Date(r.created_at) >= now.getTime() - 30 * 864e5);
  const tokens = (r: Row) => r.input_tokens + r.output_tokens;

  const byModel = Object.entries(Object.groupBy(rows, (r) => r.model));
  const byIssue = Object.values(Object.groupBy(rows.filter((r) => r.issue_id), (r) => r.issue_id!))
    .map((rs) => ({ id: rs![0].issue_id!, title: rs![0].issues?.title ?? "Deleted issue", calls: rs!.length, cost: sum(rs!) }))
    .sort((a, b) => b.cost - a.cost).slice(0, 5);

  const stat = (label: string, value: string, sub?: string) => (
    <div className="rounded-xl border border-black/10 bg-white p-4">
      <p className="text-xs text-ink/60">{label}</p>
      <p className="mt-1 text-2xl font-semibold tracking-tight">{value}</p>
      {sub && <p className="text-xs text-ink/60">{sub}</p>}
    </div>
  );

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {stat("This month", usd(sum(thisMonth)), `${thisMonth.length} replies`)}
        {stat("Last 30 days", usd(sum(last30)), `${last30.length} replies`)}
        {stat("All time", usd(sum(rows)), `${rows.length} replies`)}
        {stat("Average per reply", usd(sum(rows) / rows.length), `${Math.round(rows.reduce((t, r) => t + tokens(r), 0) / rows.length).toLocaleString()} tokens`)}
      </div>

      <Card title="By model" description="Estimated from list prices per 1M tokens. Cached input is billed at the lower rate.">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-ink/60">
            <tr><th className="pb-2 font-medium">Model</th><th className="pb-2 font-medium">Price (in / out)</th><th className="pb-2 text-right font-medium">Replies</th><th className="pb-2 text-right font-medium">Cost</th></tr>
          </thead>
          <tbody className="divide-y divide-black/10">
            {byModel.map(([m, rs]) => (
              <tr key={m}>
                <td className="py-2">{isModel(m) ? MODELS[m].label : m}</td>
                <td className="py-2 text-ink/60">{isModel(m) ? `$${MODELS[m].input} / $${MODELS[m].output}` : "—"}</td>
                <td className="py-2 text-right">{rs!.length}</td>
                <td className="py-2 text-right font-medium">{usd(sum(rs!))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {byIssue.length > 0 && (
        <Card title="Most expensive issues">
          <ul className="divide-y divide-black/10 text-sm">
            {byIssue.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-3 py-2">
                <Link href={`/issues/${i.id}`} className={linkClass}>{i.title}</Link>
                <span className="text-ink/60">{i.calls} replies · <span className="font-medium text-ink">{usd(i.cost)}</span></span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title="Recent replies">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-ink/60">
              <tr><th className="pb-2 font-medium">When</th><th className="pb-2 font-medium">Issue</th><th className="pb-2 font-medium">Model</th><th className="pb-2 text-right font-medium">Tokens</th><th className="pb-2 text-right font-medium">Cost</th></tr>
            </thead>
            <tbody className="divide-y divide-black/10">
              {rows.slice(0, 20).map((r, n) => (
                <tr key={n}>
                  <td className="whitespace-nowrap py-2 text-ink/60">{timeAgo(r.created_at)}</td>
                  <td className="py-2">{r.issues?.title ?? "—"} {!r.ok && <Badge tone="red">Failed</Badge>}</td>
                  <td className="whitespace-nowrap py-2">{isModel(r.model) ? MODELS[r.model].label : r.model}</td>
                  <td className="py-2 text-right text-ink/60">{tokens(r).toLocaleString()}</td>
                  <td className="py-2 text-right font-medium">{usd(Number(r.cost_usd))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
