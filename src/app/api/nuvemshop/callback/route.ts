import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { exchangeNsCode, ensureNsWebhooks, type NsConfig } from "@/lib/nuvemshop";

// Retorno da autorização do app na Nuvemshop: o dono da loja clica em "instalar",
// a Nuvemshop redireciona para cá com ?code=..., trocamos pelo token e guardamos.
export async function GET(request: Request) {
  const code = new URL(request.url).searchParams.get("code");
  if (!code) return new NextResponse("Código de autorização ausente.", { status: 400 });
  try {
    const tok = await exchangeNsCode(code);
    const db = createServiceClient();
    const { data: org } = await db.from("organizations").select("id").limit(1).single();
    const { data: atual } = await db.from("integrations").select("id, config").eq("type", "nuvemshop").eq("organization_id", org.id).limit(1).maybeSingle();
    const config: NsConfig = {
      ...((atual?.config as NsConfig | undefined) ?? {}),
      store_id: tok.user_id, access_token: tok.access_token, scope: tok.scope,
    };
    if (atual) await db.from("integrations").update({ config, active: true }).eq("id", atual.id);
    else await db.from("integrations").insert({ organization_id: org.id, type: "nuvemshop", config, active: true });

    const base = process.env.APP_PUBLIC_URL ?? "https://essentiale.benitechlab.com";
    const hooks = await ensureNsWebhooks(config, base);
    await db.from("app_logs").insert({ level: "info", source: "nuvemshop", organization_id: org.id, message: `App autorizado na loja ${tok.user_id}`, meta: { scope: tok.scope, webhooks: hooks } });
    return new NextResponse(
      `<!doctype html><meta charset="utf-8"><title>Integração concluída</title><body style="font-family:sans-serif;padding:40px"><h2>Integração com a Nuvemshop concluída</h2><p>Pode fechar esta página.</p></body>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  } catch (e) {
    console.error("nuvemshop callback error", e);
    return new NextResponse(`Não foi possível concluir a autorização: ${(e as Error)?.message ?? "erro"}`, { status: 500 });
  }
}
