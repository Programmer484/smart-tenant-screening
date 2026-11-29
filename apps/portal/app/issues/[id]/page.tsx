import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import Thread from "./thread";

export default async function IssuePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = (await createClient()).schema("portal");
  const { data: issue } = await db.from("issues").select("*").eq("id", id).maybeSingle();
  if (!issue) notFound();
  const [{ data: isStaff }, { data: prop }, { data: unit }, { data: msgs }, { data: notes }] = await Promise.all([
    db.rpc("is_staff", { p_property: issue.property_id }),
    db.from("properties").select("name, urgent_contact").eq("id", issue.property_id).single(),
    db.from("tenancies").select("units(label)").eq("id", issue.tenancy_id).maybeSingle(),
    db.from("messages").select("*, attachments(path)").eq("issue_id", id).order("seq"),
    db.from("issue_notes").select("id, author_name, body, created_at").eq("issue_id", id).order("id"),
  ]);
  const staff = !!isStaff;
  const { data: mgr } = staff && issue.manager_id
    ? await db.from("property_members").select("display_name").eq("property_id", issue.property_id).eq("user_id", issue.manager_id).is("revoked_at", null).maybeSingle()
    : { data: null };
  const messages = (msgs ?? []).map(({ attachments, ...m }) => ({
    ...m, attachments: (attachments as { path: string }[]).map((a) => a.path),
  }));
  return (
    <Thread initialIssue={issue} initialMessages={messages} initialNotes={notes ?? []} isStaff={staff} urgentContact={prop?.urgent_contact ?? ""}
      propertyName={prop?.name ?? ""} unitLabel={(unit as unknown as { units: { label: string } } | null)?.units.label ?? ""}
      managerName={mgr?.display_name ?? undefined} />
  );
}
