import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { verifyNsHmac } from "@/lib/nuvemshop";

// Webhooks de privacidade exigidos pela Nuvemshop. Esta integração NÃO guarda dados
// de clientes da Nuvemshop (só lê o pedido na hora do alerta), então basta registrar
// o pedido recebido; em store/redact (app desinstalado) o token da loja é apagado.
export async function handleNsLgpd(request: Request, kind: "store/redact" | "customers/redact" | "customers/data_request") {
  const raw = await request.text();
  if (!verifyNsHmac(raw, request.headers.get("x-linkedstore-hmac-sha256"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  let body: { store_id?: number | string } = {};
  try { body = JSON.parse(raw); } catch { /* ignora */ }
  const db = createServiceClient();
  if (kind === "store/redact" && body.store_id) {
    await db.from("integrations").delete().eq("type", "nuvemshop").eq("config->>store_id", String(body.store_id));
  }
  await db.from("app_logs").insert({ level: "info", source: "nuvemshop", message: `Webhook de privacidade recebido: ${kind}`, meta: { store_id: body.store_id ?? null } });
  return NextResponse.json({ ok: true });
}
