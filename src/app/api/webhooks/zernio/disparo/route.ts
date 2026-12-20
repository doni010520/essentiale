import { NextResponse, after } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { dispararCampanha } from "@/lib/campanha";

// Gatilho do agendador: confere se o modelo já foi aprovado e, estando na janela de
// horário, envia para quem ainda está pendente. Responde na hora e envia depois.
export async function GET(request: Request) {
  const url = new URL(request.url);
  const slug = url.searchParams.get("c") ?? "";
  const k = url.searchParams.get("k") ?? "";
  const db = createServiceClient();
  const { data: camp } = await db.from("disparos").select("slug, trigger_key, active, finished_at").eq("slug", slug).maybeSingle();
  if (!camp || !k || camp.trigger_key !== k) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (!camp.active || camp.finished_at) return NextResponse.json({ ok: true, motivo: "campanha encerrada" });
  after(async () => {
    try { await dispararCampanha(db, slug); } catch (e) { console.error("campanha error", e); }
  });
  return NextResponse.json({ ok: true });
}
