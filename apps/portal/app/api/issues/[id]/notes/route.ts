import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { body } = await req.json().catch(() => ({}));
  if (typeof body !== "string" || !body.trim()) return NextResponse.json({ error: "Write a note first" }, { status: 400 });
  const supabase = await createClient();
  const { error } = await supabase.schema("portal").rpc("add_issue_note", { p_issue: id, p_body: body });
  if (error) return NextResponse.json({ error: error.message }, { status: error.code === "42501" ? 403 : 400 });
  return NextResponse.json({ ok: true });
}
