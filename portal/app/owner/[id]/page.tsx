import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import {
  addUnit,
  createInvite,
  endTenancy,
  removeManager,
  revokeInvite,
  updateAssistant,
  updateDetails,
} from "./actions";

const inputClass =
  "w-full rounded-lg border border-black/10 bg-white px-4 py-2.5 text-sm text-[#1a2e2a] placeholder:text-[#1a2e2a]/40 focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/20";
const buttonClass =
  "rounded-lg bg-teal-800 px-4 py-2.5 text-sm font-medium text-white transition-opacity hover:opacity-90";
const linkButtonClass = "text-sm font-medium text-red-700 hover:underline";
const cardClass = "rounded-xl border border-black/10 bg-white p-5";
const hintClass = "block text-xs font-normal text-[#1a2e2a]/60";
const labelClass = "block text-sm font-medium text-[#1a2e2a]";

function inviteStatus(i: {
  accepted_at: string | null;
  revoked_at: string | null;
  expires_at: string;
}): string {
  if (i.accepted_at) return "accepted";
  if (i.revoked_at) return "revoked";
  if (new Date(i.expires_at) < new Date()) return "expired";
  return "pending";
}

export default async function PropertyPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string; invite?: string; email?: string }>;
}) {
  const { id } = await params;
  const { error, invite, email: inviteEmail } = await searchParams;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=/owner/${id}`);

  const db = supabase.schema("portal");
  const { data: membership } = await db
    .from("property_members")
    .select("role")
    .eq("property_id", id)
    .eq("user_id", user.id)
    .is("revoked_at", null)
    .maybeSingle();
  if (membership?.role !== "owner") notFound();

  const [property, staff, units, invitations, members, tenancies] = await Promise.all([
    db.from("properties").select("name, address, resident_info, urgent_contact").eq("id", id).maybeSingle(),
    db.from("property_staff").select("assistant_guidance, staff_notes").eq("property_id", id).maybeSingle(),
    db.from("units").select("id, label").eq("property_id", id).order("label"),
    db
      .from("invitations")
      .select("id, email, role, display_name, expires_at, accepted_at, revoked_at, units(label)")
      .eq("property_id", id)
      .order("created_at", { ascending: false }),
    db
      .from("property_members")
      .select("user_id, display_name, role, revoked_at")
      .eq("property_id", id)
      .order("created_at"),
    db
      .from("tenancies")
      .select("id, ended_at, units!inner(label, property_id), residents(full_name)")
      .eq("units.property_id", id)
      .order("ended_at", { ascending: true, nullsFirst: true })
      .order("started_at", { ascending: false }),
  ]);
  if (!property.data || !staff.data) notFound();

  const p = property.data;
  const s = staff.data;

  return (
    <main className="mx-auto max-w-2xl space-y-6 p-4 text-[#1a2e2a]">
      <header className="space-y-1">
        <Link href="/owner" className="text-sm font-medium text-teal-700 hover:underline">
          ← All properties
        </Link>
        <h1 className="text-xl font-semibold">{p.name}</h1>
      </header>

      {error && (
        <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">
          {error}
        </p>
      )}

      <section className={cardClass}>
        <h2 className="text-base font-semibold">Details</h2>
        <form action={updateDetails.bind(null, id)} className="mt-4 space-y-4">
          <label className={labelClass}>
            Name
            <input name="name" required defaultValue={p.name} className={`${inputClass} mt-1`} />
          </label>
          <label className={labelClass}>
            Address
            <input name="address" defaultValue={p.address} className={`${inputClass} mt-1`} />
          </label>
          <label className={labelClass}>
            Resident info
            <span className={hintClass}>Shown to residents</span>
            <textarea name="resident_info" rows={3} defaultValue={p.resident_info} className={`${inputClass} mt-1`} />
          </label>
          <label className={labelClass}>
            Urgent contact
            <span className={hintClass}>Shown to residents for emergencies, e.g. 24/7 line</span>
            <textarea name="urgent_contact" rows={3} defaultValue={p.urgent_contact} className={`${inputClass} mt-1`} />
          </label>
          <button type="submit" className={buttonClass}>Save details</button>
        </form>
      </section>

      <section className={cardClass}>
        <h2 className="text-base font-semibold">Assistant</h2>
        <form action={updateAssistant.bind(null, id)} className="mt-4 space-y-4">
          <label className={labelClass}>
            Assistant guidance
            <span className={hintClass}>
              Approved guidance the assistant may use — preferred trades, shutoff locations, what residents may fix themselves
            </span>
            <textarea name="assistant_guidance" rows={4} defaultValue={s.assistant_guidance} className={`${inputClass} mt-1`} />
          </label>
          <label className={labelClass}>
            Staff notes
            <span className={hintClass}>Private — never shown to residents or the assistant</span>
            <textarea name="staff_notes" rows={4} defaultValue={s.staff_notes} className={`${inputClass} mt-1`} />
          </label>
          <button type="submit" className={buttonClass}>Save assistant settings</button>
        </form>
      </section>

      <section className={cardClass}>
        <h2 className="text-base font-semibold">Units</h2>
        {units.data?.length ? (
          <ul className="mt-3 divide-y divide-black/10">
            {units.data.map((u) => (
              <li key={u.id} className="py-2 text-sm">{u.label}</li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 text-sm text-[#1a2e2a]/60">No units yet.</p>
        )}
        <form action={addUnit.bind(null, id)} className="mt-4 flex items-end gap-2">
          <label className={`${labelClass} flex-1`}>
            Unit label
            <input name="label" required placeholder="e.g. 2B" className={`${inputClass} mt-1`} />
          </label>
          <button type="submit" className={buttonClass}>Add unit</button>
        </form>
      </section>

      <section className={cardClass}>
        <h2 className="text-base font-semibold">Invitations</h2>

        {invite && (
          <div className="mt-4 rounded-lg border border-teal-200 bg-teal-50 p-4 text-sm text-teal-900">
            <p>
              Send this link to the recipient. It expires in 7 days and only works for{" "}
              <strong>{inviteEmail}</strong>.
            </p>
            <p className="mt-2 break-all font-mono text-xs">{invite}</p>
          </div>
        )}

        <form action={createInvite.bind(null, id)} className="mt-4 space-y-4">
          <label className={labelClass}>
            Role
            <select name="role" defaultValue="resident" className={`${inputClass} mt-1`}>
              <option value="resident">Resident</option>
              <option value="manager">Manager</option>
            </select>
          </label>
          <label className={labelClass}>
            Email
            <input type="email" name="email" required className={`${inputClass} mt-1`} />
          </label>
          <label className={labelClass}>
            Name
            <input name="name" className={`${inputClass} mt-1`} />
          </label>
          <label className={labelClass}>
            Unit
            <span className={hintClass}>Required for residents</span>
            <select name="unit" defaultValue="" className={`${inputClass} mt-1`}>
              <option value="">Choose a unit</option>
              {units.data?.map((u) => (
                <option key={u.id} value={u.id}>{u.label}</option>
              ))}
            </select>
          </label>
          <button type="submit" className={buttonClass}>Create invitation</button>
        </form>

        {invitations.data?.length ? (
          <ul className="mt-6 divide-y divide-black/10">
            {invitations.data.map((i) => {
              const status = inviteStatus(i);
              const unitLabel = (i.units as unknown as { label: string } | null)?.label;
              return (
                <li key={i.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                  <div>
                    <p className="font-medium">{i.email}</p>
                    <p className="text-xs text-[#1a2e2a]/60">
                      {i.role}
                      {unitLabel ? ` · ${unitLabel}` : ""} · {status}
                    </p>
                  </div>
                  {status === "pending" && (
                    <form action={revokeInvite.bind(null, id)}>
                      <input type="hidden" name="invitation" value={i.id} />
                      <button type="submit" className={linkButtonClass}>Revoke</button>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="mt-6 text-sm text-[#1a2e2a]/60">No invitations yet.</p>
        )}
      </section>

      <section className={cardClass}>
        <h2 className="text-base font-semibold">Managers</h2>
        <ul className="mt-3 divide-y divide-black/10">
          {members.data?.map((m) => {
            const active = !m.revoked_at;
            return (
              <li key={m.user_id} className="flex items-center justify-between gap-3 py-3 text-sm">
                <div>
                  <p className="font-medium">{m.display_name}</p>
                  <p className="text-xs text-[#1a2e2a]/60">
                    {m.role} · {active ? "active" : "removed"}
                  </p>
                </div>
                {active && m.role === "manager" && (
                  <form action={removeManager.bind(null, id)}>
                    <input type="hidden" name="user" value={m.user_id} />
                    <button type="submit" className={linkButtonClass}>Remove</button>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      <section className={cardClass}>
        <h2 className="text-base font-semibold">Residents</h2>
        {tenancies.data?.length ? (
          <ul className="mt-3 divide-y divide-black/10">
            {tenancies.data.map((t) => {
              const active = !t.ended_at;
              return (
                <li key={t.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                  <div>
                    <p className="font-medium">{(t.residents as unknown as { full_name: string } | null)?.full_name ?? "Unknown resident"}</p>
                    <p className="text-xs text-[#1a2e2a]/60">
                      {(t.units as unknown as { label: string } | null)?.label} · {active ? "active" : "ended"}
                    </p>
                  </div>
                  {active && (
                    <form action={endTenancy.bind(null, id)}>
                      <input type="hidden" name="tenancy" value={t.id} />
                      <button type="submit" className={linkButtonClass}>End tenancy</button>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="mt-3 text-sm text-[#1a2e2a]/60">No residents yet.</p>
        )}
      </section>
    </main>
  );
}
