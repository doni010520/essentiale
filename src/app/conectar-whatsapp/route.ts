import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";

// Link FIXO para o dono da loja conectar o WhatsApp na API oficial (coexistência) pela Zernio.
// O link de conexão da Zernio expira em poucas horas; este endereço gera um novo a cada
// acesso e redireciona. Protegido por ?k= (chave guardada em integrations, type "zernio").
// Config: { api_key, profile_id, connect_key, brand_name }
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const k = new URL(request.url).searchParams.get("k") ?? "";
  const db = createServiceClient();
  const { data } = await db.from("integrations").select("config").eq("type", "zernio").eq("active", true).limit(1).maybeSingle();
  const cfg = (data?.config ?? {}) as { api_key?: string; profile_id?: string; connect_key?: string; brand_name?: string };
  if (!cfg.api_key || !cfg.profile_id || !cfg.connect_key || k !== cfg.connect_key) {
    return new NextResponse("Link inválido.", { status: 404 });
  }
  try {
    const q = new URLSearchParams({ profileId: cfg.profile_id, welcome: "true", brandName: cfg.brand_name ?? "Essentiale Fragrance" });
    const r = await fetch(`https://zernio.com/api/v1/connect/whatsapp?${q}`, {
      headers: { Authorization: `Bearer ${cfg.api_key}` },
      cache: "no-store",
    });
    const j = (await r.json().catch(() => ({}))) as { authUrl?: string };
    if (!r.ok || !j.authUrl) throw new Error(`zernio HTTP ${r.status}`);
    return NextResponse.redirect(j.authUrl, 302);
  } catch (e) {
    console.error("conectar-whatsapp", e);
    return new NextResponse("Não foi possível gerar o link de conexão agora. Tente de novo em instantes.", { status: 502 });
  }
}
