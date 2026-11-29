import Link from "next/link";
import { createClient } from "@/lib/supabase/server";

type Row = {
  id: string; title: string; urgency: string | null; responder: string; summary: string | null;
  staff_reason: string | null; waiting_since: string | null; updated_at: string;
  properties: { name: string }; tenancies: { units: { label: string } };
  property_id: string; manager_id: string | null;
};

const badge: Record<string, string> = {
  emergency: "bg-red-100 text-red-800", high: "bg-orange-100 text-orange-800",
  normal: "bg-black/5 text-[#1a2e2a]/70", low: "bg-black/5 text-[#1a2e2a]/50",
};

export default async function Inbox({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const resolved = (await searchParams).show === "resolved";
  const db = (await createClient()).schema("portal");
  const { data: members } = await db.from("property_members").select("property_id, user_id, display_name");
  const name = (r: Row) => members?.find((m) => m.property_id === r.property_id && m.user_id === r.manager_id)?.display_name ?? "Manager";
  const { data } = await db.from("issues")
    .select("*, properties(name), tenancies(units(label))")
    .eq("resolution", resolved ? "resolved" : "open");
  const rows = (data ?? []) as unknown as Row[];
  const waiting = (r: Row) => r.responder === "waiting_staff";
  rows.sort((a, b) =>
    Number(waiting(b)) - Number(waiting(a)) ||
    (waiting(a) ? +new Date(a.waiting_since ?? a.updated_at) - +new Date(b.waiting_since ?? b.updated_at) : 0) ||
    +new Date(b.updated_at) - +new Date(a.updated_at));
  const now = new Date().getTime();
  const mins = (s: string) => Math.max(0, Math.round((now - +new Date(s)) / 60000));

  return (
    <main className="mx-auto max-w-3xl p-4">
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-xl font-semibold">{resolved ? "Resolved" : "Inbox"}</h1>
        <Link href={resolved ? "/inbox" : "/inbox?show=resolved"} className="text-sm font-medium text-teal-800 hover:underline">
          {resolved ? "Show open" : "Show resolved"}
        </Link>
      </div>
      {!rows.length && <p className="text-sm text-[#1a2e2a]/60">Nothing here.</p>}
      <ul className="space-y-2">
        {rows.map((r) => (
          <li key={r.id}>
            <Link href={`/issues/${r.id}`} className="block rounded-lg border border-black/10 bg-white p-3 text-sm hover:bg-black/[0.02]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{r.title}</span>
                {r.urgency && <span className={`rounded px-1.5 py-0.5 text-xs ${badge[r.urgency]}`}>{r.urgency}</span>}
                <span className="ml-auto text-xs">
                  {waiting(r) ? (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-900">
                      Needs staff{r.waiting_since && ` · waiting ${mins(r.waiting_since)} min`}
                    </span>
                  ) : r.responder === "manager" ? `${name(r)} handling` : "Assistant"}
                </span>
              </div>
              <p className="text-xs text-[#1a2e2a]/60">{r.properties.name} · Unit {r.tenancies.units.label}</p>
              {r.summary && <p className="mt-1">{r.summary}</p>}
              {r.staff_reason && <p className="mt-1 text-xs text-amber-800">{r.staff_reason}</p>}
            </Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
