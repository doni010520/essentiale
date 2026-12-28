import { NextResponse } from "next/server";
import { parseUazapiWebhook, parseUazapiStatus } from "@/lib/whatsapp/uazapi";
import { persistInbound, persistStatusUpdates } from "@/lib/whatsapp/inbound";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { logEvent } from "@/lib/log";

export async function POST(request: Request) {
  // Verifica token compartilhado (configurado no painel uazapi e em UAZAPI_WEBHOOK_TOKEN).
  const webhookToken = process.env.UAZAPI_WEBHOOK_TOKEN;
  if (webhookToken) {
    const incoming =
      request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
      request.headers.get("x-webhook-token") ??
      new URL(request.url).searchParams.get("token");
    if (incoming !== webhookToken) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  // Limite por IP depois do token (o token é a barreira de segurança). Mensagens, recibos de
  // entregue/lido e grupos caem no mesmo balde: 300/min descartava mensagem de cliente sem rastro.
  const rl = rateLimit(`uazapi:${getClientIp(request)}`, 3000, 60_000);
  if (!rl.ok) {
    void logEvent("error", "uazapi", `Webhook acima do limite: eventos descartados (nova tentativa em ${rl.retryAfterMs}ms)`, {});
    return NextResponse.json({ error: "Too Many Requests" }, {
      status: 429,
      headers: { "Retry-After": String(Math.ceil(rl.retryAfterMs / 1000)) },
    });
  }

  let payload: Record<string, unknown> | undefined;
  try {
    payload = await request.json();
    const messages = parseUazapiWebhook(payload);
    if (messages.length) await persistInbound(messages);
    const updates = parseUazapiStatus(payload);
    if (updates.length) await persistStatusUpdates(updates);
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error("uazapi webhook error", e);
    const m = (payload?.message ?? (payload?.messages as unknown[] | undefined)?.[0]) as Record<string, unknown> | undefined;
    void logEvent("error", "uazapi", `webhook falhou: ${(e as Error)?.message?.slice(0, 300) ?? e}`, {
      messageid: m?.messageid ?? m?.id, chatid: m?.chatid, type: m?.messageType,
    });
    return NextResponse.json({ ok: false }, { status: 200 }); // 200 evita reenvio em loop
  }
}
