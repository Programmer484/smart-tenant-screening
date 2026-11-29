import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { SubmitButton } from "../ui-client";
import { Badge, button, Card, EmptyState, Field, inputClass, Notice, Page, PageHeader } from "../ui";

async function createProperty(formData: FormData) {
  "use server";
  const supabase = await createClient();
  const { data: id, error } = await supabase.schema("portal").rpc("create_property", {
    p_name: String(formData.get("name") ?? "").trim(),
    p_display_name: String(formData.get("display_name") ?? "").trim(),
  });
  revalidatePath("/owner");
  if (error) redirect(`/owner?new=1&error=${encodeURIComponent(error.message)}`);
  redirect(`/owner/${id}`);
}

function CreateForm() {
  return (
    <form action={createProperty} className="space-y-4">
      <Field label="Property name" hint="e.g. Maple Court">
        <input name="name" required className={inputClass} />
      </Field>
      <Field label="Your name as residents see it" hint="Shown next to your replies, e.g. 'Sam from Maple Property'">
        <input name="display_name" required className={inputClass} />
      </Field>
      <SubmitButton pending="Creating…">Create property</SubmitButton>
    </form>
  );
}

export default async function OwnerHome({ searchParams }: { searchParams: Promise<{ error?: string; new?: string; deleted?: string }> }) {
  const { error, new: isNew, deleted } = await searchParams;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login?next=/owner");
  const db = supabase.schema("portal");

  const { data: rows } = await db
    .from("property_members")
    .select("property_id, role, properties(name, address)")
    .eq("user_id", user.id)
    .is("revoked_at", null);

  const props = await Promise.all((rows ?? []).map(async (r) => {
    const [units, residents, issues] = await Promise.all([
      db.from("units").select("id", { count: "exact", head: true }).eq("property_id", r.property_id),
      db.from("tenancies").select("id, units!inner(property_id)", { count: "exact", head: true })
        .eq("units.property_id", r.property_id).is("ended_at", null),
      db.from("issues").select("id", { count: "exact", head: true }).eq("property_id", r.property_id).eq("resolution", "open"),
    ]);
    const p = r.properties as unknown as { name: string; address: string } | null;
    return { id: r.property_id, role: r.role, name: p?.name ?? "Untitled property", address: p?.address ?? "",
      units: units.count ?? 0, residents: residents.count ?? 0, issues: issues.count ?? 0 };
  }));
  props.sort((a, b) => a.name.localeCompare(b.name));

  return (
    <Page>
      <PageHeader
        title="Properties"
        description="Set up properties, invite residents and managers, and tell the assistant how your building works."
        actions={props.length > 0 && !isNew ? <Link href="/owner?new=1" className={button.primary}>New property</Link> : undefined}
      />
      {deleted && <Notice>Deleted {deleted}.</Notice>}
      {error && <Notice tone="red">{error}</Notice>}

      {!props.length ? (
        <>
          <EmptyState title="Set up your first property"
            body="Add a property, then add its units and invite residents. Residents report problems and the assistant helps them first." />
          <Card title="New property"><CreateForm /></Card>
        </>
      ) : (
        <>
          {isNew && <Card title="New property"><CreateForm /></Card>}
          <ul className="space-y-2">
            {props.map((p) => {
              const owner = p.role === "owner";
              const body = (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{p.name}</span>
                    <Badge tone={owner ? "teal" : "blue"}>{owner ? "Owner" : "Manager"}</Badge>
                  </div>
                  {p.address && <p className="mt-0.5 text-sm text-ink/60">{p.address}</p>}
                  <p className="mt-2 text-xs text-ink/60">
                    {p.units} {p.units === 1 ? "unit" : "units"} · {p.residents} current {p.residents === 1 ? "resident" : "residents"} · {p.issues} open {p.issues === 1 ? "issue" : "issues"}
                  </p>
                </>
              );
              return (
                <li key={p.id}>
                  {owner ? (
                    <Link href={`/owner/${p.id}`} className="block rounded-xl border border-black/10 bg-white p-4 hover:border-teal-800/30">{body}</Link>
                  ) : (
                    <div className="rounded-xl border border-black/10 bg-white p-4">
                      {body}
                      <p className="mt-2 flex flex-wrap items-center gap-x-3 text-sm text-ink/60">
                        Only the owner can change settings
                        <Link href="/inbox" className="font-medium text-teal-800 hover:underline">Open inbox</Link>
                      </p>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Page>
  );
}
