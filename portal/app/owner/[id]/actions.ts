"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const str = (fd: FormData, key: string) => String(fd.get(key) ?? "").trim();

// ponytail: errors go back to the page as ?error=, no toast state.
function fail(id: string, message: string): never {
  redirect(`/owner/${id}?error=${encodeURIComponent(message)}`);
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
  revalidatePath(`/owner/${id}`);
  if (error) fail(id, error.message);
}

export async function updateAssistant(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .from("property_staff")
    .update({
      assistant_guidance: str(formData, "assistant_guidance"),
      staff_notes: str(formData, "staff_notes"),
    })
    .eq("property_id", id);
  revalidatePath(`/owner/${id}`);
  if (error) fail(id, error.message);
}

export async function addUnit(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .from("units")
    .insert({ property_id: id, label: str(formData, "label") });
  revalidatePath(`/owner/${id}`);
  if (error) fail(id, error.message);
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
  revalidatePath(`/owner/${id}`);
  if (error) fail(id, error.message);

  const h = await headers();
  const origin = h.get("origin") ?? `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`;
  redirect(
    `/owner/${id}?invite=${encodeURIComponent(`${origin}/invite/${token}`)}&email=${encodeURIComponent(email)}`,
  );
}

export async function revokeInvite(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .rpc("revoke_invitation", { p_invitation: str(formData, "invitation") });
  revalidatePath(`/owner/${id}`);
  if (error) fail(id, error.message);
}

export async function removeManager(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .rpc("revoke_member", { p_property: id, p_user: str(formData, "user") });
  revalidatePath(`/owner/${id}`);
  if (error) fail(id, error.message);
}

export async function endTenancy(id: string, formData: FormData) {
  const supabase = await createClient();
  const { error } = await supabase
    .schema("portal")
    .rpc("end_tenancy", { p_tenancy: str(formData, "tenancy") });
  revalidatePath(`/owner/${id}`);
  if (error) fail(id, error.message);
}
