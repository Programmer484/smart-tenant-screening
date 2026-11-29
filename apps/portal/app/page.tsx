import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { button, Card, EmptyState, Notice, Page, PageHeader, StatusBadge, timeAgo, UrgencyBadge } from "./ui";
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
      <Page narrow>
        <PageHeader title="Welcome" description="Report and track problems in your home." />
        <EmptyState title="You're not set up yet"
          body="You need an invitation from your property manager to use this portal. Ask them to send one to your email."
          action={<Link href="/owner" className={button.secondary}>Set up a property</Link>} />
      </Page>
    );
  }

  const { data: issues } = await db.from("issues")
    .select("id, tenancy_id, title, resolution, responder, urgency, updated_at").order("updated_at", { ascending: false });

  return (
    <Page narrow>
      {tenancies.map((t) => {
        const p = t.units.properties;
        const mine = (issues ?? []).filter((i) => i.tenancy_id === t.id);
        const list = [...mine.filter((i) => i.resolution !== "resolved"), ...mine.filter((i) => i.resolution === "resolved")];
        return (
          <div key={t.id} className="space-y-6">
            <PageHeader title={p.name} description={`Unit ${t.units.label} · ${p.address}`} />
            <Card title="Report a problem"><ReportForm tenancyId={t.id} /></Card>

            <section className="space-y-2">
              <h2 className="text-base font-semibold">Your reports</h2>
              {!list.length ? (
                <EmptyState title="No reports yet" body="Use the form above when something needs fixing." />
              ) : (
                <ul className="space-y-2">
                  {list.map((i) => (
                    <li key={i.id}>
                      <Link href={`/issues/${i.id}`} className="block rounded-xl border border-black/10 bg-white p-4 hover:border-teal-800/30">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{i.title}</span>
                          <UrgencyBadge value={i.urgency} />
                          <span className="ml-auto"><StatusBadge issue={i} forStaff={false} /></span>
                        </div>
                        <p className="mt-1 text-xs text-ink/60">Updated {timeAgo(i.updated_at)}</p>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {p.urgent_contact && <Notice tone="red" title="Emergencies">{p.urgent_contact}</Notice>}
            {p.resident_info && (
              <Card title="About your building"><p className="whitespace-pre-wrap text-sm">{p.resident_info}</p></Card>
            )}
          </div>
        );
      })}
    </Page>
  );
}
