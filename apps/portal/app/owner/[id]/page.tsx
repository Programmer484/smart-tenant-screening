import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { ConfirmByTyping, SubmitButton } from "../../ui-client";
import { Badge, Card, EmptyState, Field, inputClass, linkClass, Notice, Page, PageHeader, Tabs, type Tone } from "../../ui";
import Costs from "./costs";
import { MODELS } from "@/lib/models.ts";
import { addUnit, createInvite, deleteProperty, endTenancy, removeManager, revokeInvite, updateAssistant, updateDetails } from "./actions";
import { CopyLink } from "./copy-link";

// Prefilled when a property has no guidance yet; only saved once the owner hits Save.
// ponytail: a rough starting point with a few examples, not a complete checklist
const GUIDANCE_TEMPLATE = `Residents may do themselves:
- Reset a tripped breaker or an outlet with TEST/RESET buttons
- Replace light bulbs, and thermostat or smoke alarm batteries
- Close the shutoff valve under a sink or toilet to stop a leak

Where things are:
- Breaker panel: (e.g. hallway closet)
- Water shutoffs: (e.g. under each sink; main in the basement)
- Water heater: (e.g. kitchen closet; residents should not touch it)

Preferred trades (staff book them):
- Plumber: (e.g. Rapid Plumbing)
- Electrician:

Staff approve all visits and spending.`;

const TABS = [["people", "People"], ["units", "Units"], ["details", "Details"], ["assistant", "Assistant"], ["costs", "Costs"]] as const;

function inviteStatus(i: { accepted_at: string | null; revoked_at: string | null; expires_at: string }): { label: string; tone: Tone } {
  if (i.accepted_at) return { label: "Accepted", tone: "green" };
  if (i.revoked_at) return { label: "Revoked", tone: "neutral" };
  if (new Date(i.expires_at) < new Date()) return { label: "Expired", tone: "amber" };
  return { label: "Pending", tone: "teal" };
}

export default async function PropertyPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string; error?: string; saved?: string; invite?: string; email?: string }>;
}) {
  const { id } = await params;
  const sp = await searchParams;
  const tab = TABS.some(([k]) => k === sp.tab) ? sp.tab! : "people";

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=/owner/${id}`);

  const db = supabase.schema("portal");
  const { data: membership } = await db.from("property_members").select("role")
    .eq("property_id", id).eq("user_id", user.id).is("revoked_at", null).maybeSingle();
  if (membership?.role !== "owner") notFound();

  const [property, staff, units, invitations, members, tenancies] = await Promise.all([
    db.from("properties").select("name, address, resident_info, urgent_contact").eq("id", id).maybeSingle(),
    db.from("property_staff").select("assistant_guidance, assistant_model").eq("property_id", id).maybeSingle(),
    db.from("units").select("id, label").eq("property_id", id).order("label"),
    db.from("invitations").select("id, email, role, display_name, expires_at, accepted_at, revoked_at, units(label)")
      .eq("property_id", id).order("created_at", { ascending: false }),
    db.from("property_members").select("user_id, display_name, role").eq("property_id", id).is("revoked_at", null).order("created_at"),
    db.from("tenancies").select("id, ended_at, unit_id, units!inner(label, property_id), residents(full_name)")
      .eq("units.property_id", id).order("ended_at", { ascending: true, nullsFirst: true }).order("started_at", { ascending: false }),
  ]);
  if (!property.data || !staff.data) notFound();
  const p = property.data;
  const s = staff.data;
  const unitList = units.data ?? [];
  const inviteList = invitations.data ?? [];
  const memberList = members.data ?? [];
  const tenancyList = tenancies.data ?? [];
  const nameOf = (t: (typeof tenancyList)[number]) => (t.residents as unknown as { full_name: string } | null)?.full_name ?? "Unknown resident";
  const occupant = (unitId: string) => tenancyList.find((t) => t.unit_id === unitId && !t.ended_at);

  const steps = [
    { done: unitList.length > 0, label: "Add units", tab: "units" },
    { done: inviteList.length > 0 || memberList.some((m) => m.role !== "owner"), label: "Invite residents or managers", tab: "people" },
    { done: s.assistant_guidance.trim() !== "", label: "Tell the assistant how your building works", tab: "assistant" },
  ];

  return (
    <Page>
      <PageHeader title={p.name} description={p.address || "No address yet. Add one in Details."} back={{ href: "/owner", label: "Properties" }} />
      {sp.error && <Notice tone="red">{sp.error}</Notice>}
      {sp.saved && <Notice>Saved.</Notice>}

      {steps.some((x) => !x.done) && (
        <Card title="Finish setting up">
          <ol className="space-y-2 text-sm">
            {steps.map((x) => (
              <li key={x.label} className="flex items-center gap-2">
                <span aria-hidden className={x.done ? "text-emerald-700" : "text-ink/40"}>{x.done ? "✓" : "○"}</span>
                <Link href={`/owner/${id}?tab=${x.tab}`} className={x.done ? "text-ink/60 line-through" : linkClass}>{x.label}</Link>
                {x.done && <span className="sr-only">(done)</span>}
              </li>
            ))}
          </ol>
        </Card>
      )}

      <Tabs tabs={TABS.map(([k, label]) => ({ href: `/owner/${id}?tab=${k}`, label, active: tab === k }))} />

      {tab === "people" && (
        <>
          <Card title="Residents" description="Ending a tenancy removes that resident's access to the portal right away.">
            {tenancyList.length ? (
              <ul className="divide-y divide-black/10">
                {tenancyList.map((t) => (
                  <li key={t.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                    <div>
                      <p className="font-medium">{nameOf(t)}</p>
                      <p className="text-xs text-ink/60">Unit {(t.units as unknown as { label: string }).label}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge tone={t.ended_at ? "neutral" : "green"}>{t.ended_at ? "Moved out" : "Current"}</Badge>
                      {!t.ended_at && (
                        <form action={endTenancy.bind(null, id)} className="text-right">
                          <input type="hidden" name="tenancy" value={t.id} />
                          <SubmitButton variant="dangerQuiet" pending="Ending…"
                            confirm={`End ${nameOf(t)}'s tenancy? They lose access to their reports immediately.`}>End tenancy</SubmitButton>
                        </form>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-ink/60">No residents yet. Invite one below once you have added a unit.</p>}
          </Card>

          <Card title="Managers" description="Managers answer residents and handle issues.">
            <ul className="divide-y divide-black/10">
              {memberList.map((m) => (
                <li key={m.user_id} className="flex items-center justify-between gap-3 py-3 text-sm">
                  <span className="font-medium">{m.display_name}</span>
                  <div className="flex items-center gap-2">
                    <Badge tone={m.role === "owner" ? "teal" : "blue"}>{m.role === "owner" ? "Owner" : "Manager"}</Badge>
                    {m.role === "manager" && (
                      <form action={removeManager.bind(null, id)}>
                        <input type="hidden" name="user" value={m.user_id} />
                        <SubmitButton variant="dangerQuiet" pending="Removing…"
                          confirm={`Remove ${m.display_name} as a manager? They lose access to this property's issues.`}>Remove</SubmitButton>
                      </form>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </Card>

          <Card title="Invite someone">
            {sp.invite && (
              <div className="mb-4 space-y-2">
                <Notice title="Invitation created">
                  Send this link to {sp.email}. It works only for that email and expires in 7 days.
                </Notice>
                <p className="break-all rounded-lg bg-canvas px-3 py-2 font-mono text-xs">{sp.invite}</p>
                <CopyLink text={sp.invite} />
              </div>
            )}
            <form action={createInvite.bind(null, id)} className="space-y-4">
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Role</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {[["resident", "Resident", "Reports problems for one unit"], ["manager", "Manager", "Answers residents and handles issues"]].map(([v, t, d]) => (
                    <label key={v} className="flex cursor-pointer gap-3 rounded-lg border border-black/10 p-3 has-[:checked]:border-teal-800 has-[:checked]:bg-teal-50">
                      <input type="radio" name="role" value={v} defaultChecked={v === "resident"} className="mt-1" />
                      <span className="text-sm"><b className="block font-medium">{t}</b><span className="text-ink/60">{d}</span></span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <Field label="Email"><input type="email" name="email" required autoComplete="off" className={inputClass} /></Field>
              <Field label="Name"><input name="name" autoComplete="off" className={inputClass} /></Field>
              {unitList.length ? (
                <div>
                  <Field label="Unit" hint="Only for residents">
                    <select name="unit" defaultValue="" className={inputClass}>
                      <option value="">Choose a unit</option>
                      {unitList.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
                    </select>
                  </Field>
                </div>
              ) : (
                <Notice tone="amber">
                  Residents need a unit. <Link href={`/owner/${id}?tab=units`} className={linkClass}>Add a unit first</Link>. You can still invite a manager.
                </Notice>
              )}
              <SubmitButton pending="Creating…">Create invitation</SubmitButton>
            </form>
          </Card>

          {inviteList.length > 0 && (
            <Card title="Invitations">
              <ul className="divide-y divide-black/10">
                {inviteList.map((i) => {
                  const st = inviteStatus(i);
                  const unitLabel = (i.units as unknown as { label: string } | null)?.label;
                  return (
                    <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                      <div className="min-w-0">
                        <p className="truncate font-medium">{i.email}</p>
                        <p className="text-xs text-ink/60">{i.role === "manager" ? "Manager" : "Resident"}{unitLabel ? ` · Unit ${unitLabel}` : ""}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge tone={st.tone}>{st.label}</Badge>
                        {st.label === "Pending" && (
                          <form action={revokeInvite.bind(null, id)}>
                            <input type="hidden" name="invitation" value={i.id} />
                            <SubmitButton variant="dangerQuiet" pending="Revoking…" confirm="Revoke this invitation? The link stops working.">Revoke</SubmitButton>
                          </form>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}
        </>
      )}

      {tab === "units" && (
        <>
          <Card title="Units">
            {unitList.length ? (
              <ul className="grid gap-2 sm:grid-cols-2">
                {unitList.map((u) => {
                  const o = occupant(u.id);
                  return (
                    <li key={u.id} className="flex items-center justify-between gap-2 rounded-lg border border-black/10 px-3 py-2 text-sm">
                      <span className="font-medium">{u.label}</span>
                      <span className="text-ink/60">{o ? nameOf(o) : "Vacant"}</span>
                    </li>
                  );
                })}
              </ul>
            ) : <EmptyState title="No units yet" body="Residents are invited to a unit, so add each apartment or space first." />}
          </Card>
          <Card title="Add a unit">
            <form action={addUnit.bind(null, id)} className="space-y-4">
              <Field label="Unit name" hint="e.g. 1A, Basement, Unit 3"><input name="label" required className={inputClass} /></Field>
              <SubmitButton pending="Adding…">Add unit</SubmitButton>
            </form>
          </Card>
        </>
      )}

      {tab === "details" && (
        <>
          <Card title="What residents see">
            <form action={updateDetails.bind(null, id)} className="space-y-4">
              <Field label="Property name"><input name="name" required defaultValue={p.name} className={inputClass} /></Field>
              <Field label="Address"><input name="address" defaultValue={p.address} className={inputClass} /></Field>
              <Field label="Resident info" hint="Shown on residents' home page — bin days, laundry hours, parking">
                <textarea name="resident_info" rows={3} defaultValue={p.resident_info} className={inputClass} />
              </Field>
              <Field label="Urgent contact" hint="Shown prominently and used by the assistant in emergencies, e.g. 24/7 line">
                <textarea name="urgent_contact" rows={3} defaultValue={p.urgent_contact} className={inputClass} />
              </Field>
              <SubmitButton pending="Saving…">Save</SubmitButton>
            </form>
          </Card>
          <Card tone="danger" title="Delete property">
            <p className="mb-4 text-sm">Deletes the property, its units, invitations, and every issue, message and photo. Residents and managers lose access. This can&apos;t be undone.</p>
            <ConfirmByTyping name={p.name} label="Delete property" action={deleteProperty.bind(null, id)} />
          </Card>
        </>
      )}

      {tab === "costs" && <Costs id={id} />}

      {tab === "assistant" && (
        <Card title="Assistant settings">
          <form action={updateAssistant.bind(null, id)} className="space-y-4">
            <fieldset className="space-y-1">
              <legend className="text-sm font-medium">Model</legend>
              <p className="text-xs text-ink/60">Used for every assistant reply at this property. You can switch any time; see the Costs tab for what each reply costs.</p>
              <div className="grid gap-2 pt-1 sm:grid-cols-2">
                {Object.entries(MODELS).map(([value, m]) => (
                  <label key={value} className="flex cursor-pointer gap-3 rounded-lg border border-black/10 p-3 has-[:checked]:border-teal-800 has-[:checked]:bg-teal-50">
                    <input type="radio" name="assistant_model" value={value} defaultChecked={s.assistant_model === value} className="mt-1" />
                    <span>
                      <span className="block text-sm font-medium">{m.label}</span>
                      <span className="block text-xs text-ink/60">{m.blurb} ${m.input} in / ${m.output} out per 1M tokens.</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <Field label="Guidance for the assistant" hint="The assistant follows this when replying to residents: preferred trades, where shutoff valves are, what residents may fix themselves. It never promises visits or spending.">
              <textarea name="assistant_guidance" rows={12} defaultValue={s.assistant_guidance || GUIDANCE_TEMPLATE} className={inputClass} />
            </Field>
            <SubmitButton pending="Saving…">Save</SubmitButton>
          </form>
        </Card>
      )}
    </Page>
  );
}
