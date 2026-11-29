import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { resolution } = await req.json().catch(() => ({}));
  if (resolution !== "open" && resolution !== "resolved") return NextResponse.json({ error: "bad resolution" }, { status: 400 });
  const supabase = await createClient();
  const { error } = await supabase.schema("portal").rpc("set_resolution", { p_issue: id, p_resolution: resolution });
  if (error) return NextResponse.json({ error: error.message }, { status: error.code === "42501" ? 403 : 400 });
  return NextResponse.json({ ok: true });
}
