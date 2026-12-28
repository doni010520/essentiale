import { NextResponse, after } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { parseZernioWebhook, verifyZernioSignature, zernioAccountIds, zernioConversationRef } from "@/lib/whatsapp/zernio";
import { persistInbound, persistStatusUpdates } from "@/lib/whatsapp/inbound";
import { logEvent } from "@/lib/log";
import { campanhasAtivas, dispararCampanha, registrarStatusCampanha } from "@/lib/campanha";

// Eventos da Zernio (API Oficial em coexistência): mensagens do cliente (message.received)
// e respostas da equipe pelo celular (message.sent). Responde na hora e processa depois.
const vistos = new Map<string, number>();

export async function POST(request: Request) {
  const raw = await request.text();
  const db = createServiceClient();
  const { data: canais } = await db.from("channels").select("id, organization_id, external_id, credentials").eq("type", "zernio");
  const lista = (canais ?? []) as { id: string; organization_id: string; external_id: string | null; credentials: { webhook_secret?: string } }[];
  const assinatura = request.headers.get("x-zernio-signature");
  const validos = lista.filter((c) => verifyZernioSignature(raw, assinatura, c.credentials?.webhook_secret));
  if (!validos.length) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(raw); } catch { return NextResponse.json({ ok: true }); }

  // Dedup por id do evento (a Zernio pode reenviar).
  const evId = typeof payload.id === "string" ? payload.id : "";
  if (evId) {
    if (vistos.has(evId)) return NextResponse.json({ ok: true });
    vistos.set(evId, Date.now());
    if (vistos.size > 3000) for (const k of [...vistos.keys()].slice(0, 1500)) vistos.delete(k);
  }

  const ids = zernioAccountIds(payload);
  const canal = validos.find((c) => c.external_id && ids.includes(c.external_id)) ?? (validos.length === 1 ? validos[0] : undefined);
  const evento = String(payload.event ?? "");

  after(async () => {
    try {
      // Registro para diagnóstico (falhas de envio, desconexão, status de modelo e amostra das mensagens).
      await db.from("app_logs").insert({
        level: /failed|disconnected|rejected/.test(evento) ? "warn" : "info",
        source: "zernio-webhook", organization_id: canal?.organization_id ?? null,
        message: evento || "evento sem nome", meta: { payload: raw.length <= 6000 ? payload : { cortado: raw.slice(0, 3000) } },
      });
      if (!canal?.external_id) return;
      // Disparo de campanha: entrega/leitura/falha por contato, e saída automática quando a Meta aprova o modelo.
      if (/^message\.(delivered|read|failed)$/.test(evento)) {
        await registrarStatusCampanha(db, evento, payload);
        // Mensagens normais (IA e painel): o balão mostra entregue, lido ou não entregue.
        const m = (payload.message ?? {}) as { id?: string; platformMessageId?: string | null; error?: unknown };
        const ids = [m.platformMessageId, m.id].filter((v): v is string => !!v);
        if (ids.length && evento === "message.failed") {
          await db.from("messages").update({ status: "failed" }).eq("direction", "out").in("external_id", ids);
          void logEvent("warn", "zernio", "mensagem recusada pela Meta", { ids, erro: m.error ?? payload.error ?? null }, canal.organization_id);
        } else if (ids.length) {
          await persistStatusUpdates([{ externalId: ids[0], status: evento === "message.read" ? "read" : "delivered" }]);
        }
        return;
      }
      if (evento === "whatsapp.template.status_updated") {
        for (const slug of await campanhasAtivas(db)) await dispararCampanha(db, slug);
        return;
      }
      const ref = zernioConversationRef(payload);
      if (ref) {
        await db.from("zernio_conversations").upsert({ account_id: canal.external_id, phone: ref.phone, conversation_id: ref.conversationId, updated_at: new Date().toISOString() });
      }
      const messages = parseZernioWebhook(payload, canal.external_id);
      if (!messages.length) return;
      // Eco de algo que a própria plataforma enviou (IA/painel): já está gravado com o id
      // devolvido no envio. Sem este filtro o eco pareceria "equipe respondeu" e pausaria a IA.
      if (messages[0].fromMe) {
        // O eco pode chegar antes de o envio terminar de gravar a mensagem: espera um pouco.
        await new Promise((r) => setTimeout(r, 4000));
        const m = (payload.message ?? {}) as { id?: string; platformMessageId?: string | null };
        const ids = [m.id, m.platformMessageId].filter((v): v is string => !!v);
        if (ids.length) {
          const { data: ja } = await db.from("messages").select("id").in("external_id", ids).limit(1);
          if (ja?.length) return;
        }
      }
      await persistInbound(messages);
    } catch (e) {
      console.error("zernio webhook error", e);
    }
  });
  return NextResponse.json({ ok: true });
}
