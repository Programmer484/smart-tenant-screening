import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import ReportForm from "./report-form";

type Tenancy = {
  id: string;
  units: { label: string; properties: { name: string; address: string; resident_info: string; urgent_contact: string } };
};

export default async function Home() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  const db = supabase.schema("portal");

  const { data } = await db.from("tenancies")
    .select("id, units(label, properties(name, address, resident_info, urgent_contact))")
    .eq("resident_id", user.id).is("ended_at", null);
  const tenancies = (data ?? []) as unknown as Tenancy[];

  if (!tenancies.length) {
    const { count } = await db.from("property_members")
      .select("*", { count: "exact", head: true }).eq("user_id", user.id).is("revoked_at", null);
    if (count) redirect("/inbox");
    return (
      <main className="mx-auto max-w-xl p-4">
        <p className="text-sm">You&apos;re not enrolled in the portal yet. Ask your property manager for an invitation.</p>
        <Link href="/owner" className="mt-3 inline-block text-sm font-medium text-teal-800 hover:underline">Set up a property</Link>
      </main>
    );
  }

  const { data: issues } = await db.from("issues")
    .select("id, tenancy_id, title, resolution, responder, updated_at").order("updated_at", { ascending: false });

  return (
    <main className="mx-auto max-w-xl space-y-8 p-4">
      {tenancies.map((t) => {
        const p = t.units.properties;
        return (
          <section key={t.id} className="space-y-4">
            <div>
              <h1 className="text-xl font-semibold">{p.name}</h1>
              <p className="text-sm text-[#1a2e2a]/60">{p.address} · Unit {t.units.label}</p>
            </div>
            {p.resident_info && <p className="whitespace-pre-wrap text-sm">{p.resident_info}</p>}
            {p.urgent_contact && (
              <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
                <p className="font-semibold">Urgent problems</p>
                <p className="whitespace-pre-wrap">{p.urgent_contact}</p>
              </div>
            )}
            <ReportForm tenancyId={t.id} />
            <ul className="divide-y divide-black/10 rounded-lg border border-black/10 bg-white">
              {(issues ?? []).filter((i) => i.tenancy_id === t.id).map((i) => (
                <li key={i.id}>
                  <Link href={`/issues/${i.id}`} className="flex items-center justify-between gap-3 px-4 py-3 text-sm hover:bg-black/[0.02]">
                    <span className="font-medium">{i.title}</span>
                    <span className="shrink-0 text-xs text-[#1a2e2a]/60">
                      {i.resolution === "resolved" ? "Resolved" : "Open"} · {new Date(i.updated_at).toLocaleString()}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </main>
  );
}
