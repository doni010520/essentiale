import "server-only";
import { createServiceClient } from "@/lib/supabase/server";
import { logEvent } from "@/lib/log";
import type { Channel } from "@/lib/types";
import { UazapiProvider, parseUazapiWebhook } from "./uazapi";
import { persistInbound } from "./inbound";
import { ZernioProvider, parseZernioWebhook } from "./zernio";

// Janela: mais nova que 90s ainda pode estar sendo gravada pelo webhook (download de mídia);
// mais velha que 30 min já foi conferida por outra passada (roda a cada 3 min).
const MIN_MS = 90_000;
const MAX_MS = 30 * 60_000;

/** Das mensagens do /message/find, as recebidas de contato (fora de grupo) dentro da janela. */
export function mensagensParaRecuperar(msgs: Record<string, unknown>[], agora: number): Record<string, unknown>[] {
  return msgs.filter((m) => {
    if (m.fromMe || m.isGroup || /@g\.us/.test(String(m.chatid ?? ""))) return false;
    if (!m.id) return false;
    // Reação vira emoji na mensagem-alvo, então sempre "falta" no banco: fica de fora.
    if (/reaction|protocol|senderkey|pollupdate|ephemeral/i.test(String(m.messageType ?? ""))) return false;
    if (typeof m.reaction === "string" ? m.reaction.trim() !== "" : !!m.reaction) return false;
    const raw = Number(m.messageTimestamp ?? 0);
    const ts = raw > 1e12 ? raw : raw * 1000;
    const idade = agora - ts;
    return idade >= MIN_MS && idade <= MAX_MS;
  });
}

/**
 * Compara o que a instância uazapi recebeu nos últimos minutos com o banco e grava o que o
 * webhook perdeu. A recuperada entra só como registro (sem IA, boas-vindas ou pesquisa) e
 * gera um aviso em app_logs.
 */
export async function recuperarMensagensPerdidas(): Promise<number> {
  const db = createServiceClient();
  const { data: canais } = await db.from("channels").select("*").eq("type", "uazapi").eq("status", "connected").not("external_id", "is", null);
  let total = 0;
  for (const canal of (canais ?? []) as Channel[]) {
    try {
      const recentes = await new UazapiProvider(canal).recentMessages(200);
      const candidatas = mensagensParaRecuperar(recentes, Date.now());
      if (!candidatas.length) continue;
      const ids = candidatas.map((m) => String(m.id));
      const { data: gravadas } = await db.from("messages").select("external_id").in("external_id", ids);
      const jaTem = new Set(((gravadas ?? []) as { external_id: string }[]).map((r) => r.external_id));
      const faltando = candidatas.filter((m) => !jaTem.has(String(m.id)));
      if (!faltando.length) continue;
      const inbound = parseUazapiWebhook({ token: canal.external_id, messages: faltando }).map((m) => ({ ...m, recuperada: true }));
      if (!inbound.length) continue;
      await persistInbound(inbound);
      total += inbound.length;
    } catch (e) {
      void logEvent("warn", "varredura", `varredura da linha ${canal.name} falhou: ${(e as Error)?.message?.slice(0, 200)}`, {}, canal.organization_id);
    }
  }
  return total + (await recuperarZernio());
}

// A Zernio descarta (no parser) mensagem com mais de 15 min, então a janela dela vai até 14 min.
const ZERNIO_MAX_MS = 14 * 60_000;

/** Mesma conferência para a API oficial (Zernio): conversas com movimento recente, mensagens recebidas. */
async function recuperarZernio(): Promise<number> {
  const db = createServiceClient();
  const { data: canais } = await db.from("channels").select("*").eq("type", "zernio").eq("status", "connected").not("external_id", "is", null);
  let total = 0;
  const agora = Date.now();
  for (const canal of (canais ?? []) as Channel[]) {
    try {
      const z = new ZernioProvider(canal);
      const convs = await z.recentConversations(new Date(agora - ZERNIO_MAX_MS).toISOString());
      for (const c of convs) {
        const msgs = await z.conversationMessages(c.id, 15);
        const candidatas = msgs.filter((m) => {
          if (m.direction !== "incoming" || !m.id) return false;
          const ts = new Date(String(m.createdAt ?? m.sentAt ?? "")).getTime();
          const idade = agora - ts;
          return Number.isFinite(ts) && idade >= MIN_MS && idade <= ZERNIO_MAX_MS;
        });
        if (!candidatas.length) continue;
        const ids = candidatas.map((m) => String(m.id));
        const { data: gravadas } = await db.from("messages").select("external_id").in("external_id", ids);
        const jaTem = new Set(((gravadas ?? []) as { external_id: string }[]).map((r) => r.external_id));
        for (const m of candidatas.filter((x) => !jaTem.has(String(x.id))).reverse()) {
          // Mesmo formato do evento message.received do webhook.
          const ev = {
            event: "message.received",
            message: {
              id: m.id, platformMessageId: m.id, platform: "whatsapp", text: m.message ?? "",
              sender: { phoneNumber: m.senderPhoneNumber ?? c.participantId, name: m.senderName ?? c.participantName },
              attachments: m.attachments ?? [], createdAt: m.createdAt, metadata: m.metadata ?? {},
            },
            conversation: { id: c.id, participantId: c.participantId, participantName: c.participantName },
          };
          const inbound = parseZernioWebhook(ev, canal.external_id!).map((x) => ({ ...x, recuperada: true }));
          if (!inbound.length) continue;
          await persistInbound(inbound);
          total += inbound.length;
        }
      }
    } catch (e) {
      void logEvent("warn", "varredura", `varredura da linha ${canal.name} falhou: ${(e as Error)?.message?.slice(0, 200)}`, {}, canal.organization_id);
    }
  }
  return total;
}
