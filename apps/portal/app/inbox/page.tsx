import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { button, EmptyState, Page, PageHeader, StatusBadge, Tabs, timeAgo, UrgencyBadge } from "../ui";

type Row = {
  id: string; title: string; urgency: string | null; responder: string; resolution: string; summary: string | null;
  staff_reason: string | null; waiting_since: string | null; updated_at: string;
  properties: { name: string }; tenancies: { units: { label: string } };
  property_id: string; manager_id: string | null;
};

export default async function Inbox({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const resolved = (await searchParams).show === "resolved";
  const supabase = await createClient();
  const db = supabase.schema("portal");
  const { data: { user } } = await supabase.auth.getUser();
  const [{ data: members }, { data }, open, done] = await Promise.all([
    db.from("property_members").select("property_id, user_id, display_name, role").is("revoked_at", null),
    db.from("issues").select("*, properties(name), tenancies(units(label))").eq("resolution", resolved ? "resolved" : "open"),
    db.from("issues").select("*", { count: "exact", head: true }).eq("resolution", "open"),
    db.from("issues").select("*", { count: "exact", head: true }).eq("resolution", "resolved"),
  ]);
  const managerName = (r: Row) => members?.find((m) => m.property_id === r.property_id && m.user_id === r.manager_id)?.display_name;
  const rows = (data ?? []) as unknown as Row[];
  const waiting = (r: Row) => r.responder === "waiting_staff";
  rows.sort((a, b) =>
    Number(waiting(b)) - Number(waiting(a)) ||
    (waiting(a) ? +new Date(a.waiting_since ?? a.updated_at) - +new Date(b.waiting_since ?? b.updated_at) : 0) ||
    +new Date(b.updated_at) - +new Date(a.updated_at));
  const needsYou = rows.filter(waiting).length;

  return (
    <Page>
      <PageHeader
        title="Inbox"
        description={resolved ? "Issues that have been marked resolved." : needsYou
          ? `${needsYou} ${needsYou === 1 ? "issue needs" : "issues need"} staff. They're at the top, oldest first.`
          : "Problems reported by residents at your properties."}
      />
      <Tabs tabs={[
        { href: "/inbox", label: "Open", active: !resolved, count: open.count ?? 0 },
        { href: "/inbox?show=resolved", label: "Resolved", active: resolved, count: done.count ?? 0 },
      ]} />

      {!rows.length && (resolved
        ? <EmptyState title="No resolved issues yet" body="When you mark an issue resolved, it moves here." />
        : <InboxEmpty userId={user?.id} members={members ?? []} />)}

      <ul className="space-y-2">
        {rows.map((r) => (
          <li key={r.id}>
            <Link href={`/issues/${r.id}`}
              className={`block rounded-xl border bg-white p-4 hover:border-teal-800/30 ${waiting(r) ? "border-amber-300" : "border-black/10"}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{r.title}</span>
                <UrgencyBadge value={r.urgency} />
                <span className="ml-auto"><StatusBadge issue={r} forStaff managerName={managerName(r)} /></span>
              </div>
              <p className="mt-1 text-xs text-ink/60">
                {r.properties.name} · Unit {r.tenancies.units.label} · {waiting(r) && r.waiting_since
                  ? `waiting ${timeAgo(r.waiting_since).replace(" ago", "")}` : `updated ${timeAgo(r.updated_at)}`}
              </p>
              {r.summary && <p className="mt-2 text-sm">{r.summary}</p>}
              {waiting(r) && r.staff_reason && <p className="mt-1 text-sm text-amber-900">Why: {r.staff_reason}</p>}
            </Link>
          </li>
        ))}
      </ul>
    </Page>
  );
}

/** Explain why the inbox is empty and point at the next step. */
async function InboxEmpty({ userId, members }: { userId?: string; members: { property_id: string; user_id: string; role: string }[] }) {
  const owned = members.filter((m) => m.user_id === userId && m.role === "owner").map((m) => m.property_id);
  const { count: residents } = await (await createClient()).schema("portal").from("tenancies")
    .select("*", { count: "exact", head: true }).is("ended_at", null);
  if (owned.length && !residents) {
    return (
      <EmptyState title="No residents yet"
        body="Issues appear here once residents can report them. Invite residents from a property's People tab."
        action={<Link href={owned.length === 1 ? `/owner/${owned[0]}?tab=people` : "/owner"} className={button.primary}>Invite residents</Link>} />
    );
  }
  return <EmptyState title="You're all caught up" body="New problems reported by residents will show up here. Ones that need staff go to the top." />;
}
