import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export async function POST(req: Request) {
  const { tenancyId, title } = await req.json().catch(() => ({}));
  if (typeof tenancyId !== "string" || typeof title !== "string") return NextResponse.json({ error: "bad request" }, { status: 400 });
  const supabase = await createClient();
  const { data, error } = await supabase.schema("portal").rpc("create_issue", { p_tenancy: tenancyId, p_title: title });
  if (error) return NextResponse.json({ error: error.message }, { status: error.code === "42501" ? 403 : 400 });
  return NextResponse.json({ id: data });
}
