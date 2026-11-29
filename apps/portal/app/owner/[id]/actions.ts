"use server";

import { isModel } from "@/lib/models.ts";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";

const str = (fd: FormData, key: string) => String(fd.get(key) ?? "").trim();

// ponytail: errors go back to the page as ?error=, no toast state.
function fail(id: string, tab: string, message: string): never {
  redirect(`/owner/${id}?tab=${tab}&error=${encodeURIComponent(message)}`);
}
function done(id: string, tab: string): never {
  revalidatePath(`/owner/${id}`);
  redirect(`/owner/${id}?tab=${tab}&saved=1`);
}

export async function updateDetails(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .from("properties")
    .update({
      name: str(formData, "name"),
      address: str(formData, "address"),
      resident_info: str(formData, "resident_info"),
      urgent_contact: str(formData, "urgent_contact"),
    })
    .eq("id", id);
  if (error) fail(id, "details", error.message);
  done(id, "details");
}

export async function updateAssistant(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .from("property_staff")
    .update({
      assistant_guidance: str(formData, "assistant_guidance"),
      ...(isModel(formData.get("assistant_model")) && { assistant_model: formData.get("assistant_model") as string }),
    })
    .eq("property_id", id);
  if (error) fail(id, "assistant", error.message);
  done(id, "assistant");
}

export async function addUnit(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .from("units")
    .insert({ property_id: id, label: str(formData, "label") });
  if (error) fail(id, "units", error.message);
  done(id, "units");
}

export async function createInvite(id: string, formData: FormData) {
  const supabase = await createClient();
  const role = str(formData, "role");
  const email = str(formData, "email");
  const unit = str(formData, "unit");
  const { data: token, error } = await supabase.schema("portal").rpc("create_invitation", {
    p_property: id,
    p_role: role,
    p_email: email,
    p_unit: role === "resident" && unit ? unit : null,
    p_display_name: str(formData, "name"),
  });
  if (error) fail(id, "people", error.message);

  const h = await headers();
  const origin = h.get("origin") ?? `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`;
  revalidatePath(`/owner/${id}`);
  redirect(
    `/owner/${id}?tab=people&invite=${encodeURIComponent(`${origin}/invite/${token}`)}&email=${encodeURIComponent(email)}`,
  );
}

export async function revokeInvite(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .rpc("revoke_invitation", { p_invitation: str(formData, "invitation") });
  if (error) fail(id, "people", error.message);
  done(id, "people");
}

export async function removeManager(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .rpc("revoke_member", { p_property: id, p_user: str(formData, "user") });
  if (error) fail(id, "people", error.message);
  done(id, "people");
}

export async function endTenancy(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .rpc("end_tenancy", { p_tenancy: str(formData, "tenancy") });
  if (error) fail(id, "people", error.message);
  done(id, "people");
}

export async function deleteProperty(id: string) {
  const supabase = await createClient();
  const db = supabase.schema("portal");
  const { data: prop } = await db.from("properties").select("name").eq("id", id).maybeSingle();
  const { data: paths, error } = await db.rpc("delete_property", { p_property: id });
  if (error) fail(id, "details", error.message);
  if (paths?.length) {
    const { error: e } = await createServiceClient().storage.from("portal-attachments").remove(paths);
    if (e) console.error("delete_property: storage cleanup failed", e.message); // rows are already gone
  }
  revalidatePath("/owner");
  redirect(`/owner?deleted=${encodeURIComponent(prop?.name ?? "property")}`);
}
