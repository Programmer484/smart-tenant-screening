import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export async function GET(_: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const name = path.map(decodeURIComponent).join("/");
  if (name.includes("..")) return new NextResponse("not found", { status: 404 });
  const supabase = await createClient();
  const { data, error } = await supabase.storage.from("portal-attachments").download(name);
  if (error || !data) return new NextResponse("not found", { status: 404 });
  return new NextResponse(data, {
    headers: { "Content-Type": data.type || "application/octet-stream", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
  });
}
