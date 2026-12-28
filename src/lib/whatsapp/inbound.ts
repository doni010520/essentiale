import { createServiceClient } from "@/lib/supabase/server";
import type { InboundMessage } from "./types";
import type { Channel } from "@/lib/types";
import { storeInboundMedia } from "./media";
import { rehostImageUrl } from "./avatar";
import { runChatbot } from "./chatbot";
import { getProvider } from "./index";
import { logEvent } from "@/lib/log";
import { getAiAgent, isAiAllowed, isAiIgnored, isAutoReplyText } from "./ai";

// Cache de participantes por grupo (5 min) para resolver menções sem bater toda hora.
const groupPartsCache = new Map<string, { at: number; parts: { phone: string; lid: string }[] }>();

// Trava por conversa: os turnos da Ella rodam um de cada vez na mesma conversa. Sem isso,
// mensagens que escapam da espera de 8s abrem turnos simultâneos que mandam fotos e texto
// em dobro e repetem ferramentas. O app roda em processo único, então a trava em memória basta.
const convChains = new Map<string, Promise<unknown>>();
function runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = convChains.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  convChains.set(key, next);
  next.catch(() => {}).finally(() => {
    if (convChains.get(key) === next) convChains.delete(key);
  });
  return next;
}

/** Horário da mensagem em ms: aceita epoch em segundos ou ms (uazapi/Meta) e data ISO (Zernio). */
function timestampMs(ts: string | undefined): number {
  if (!ts) return NaN;
  if (/^\d+$/.test(ts)) {
    const n = Number(ts);
    return n < 1e12 ? n * 1000 : n;
  }
  return new Date(ts).getTime();
}

// Mensagem que chega com atraso (reentrega do webhook, varredura): só registra, sem resposta automática.
const STALE_MS = 10 * 60_000;

/** Troca "@<número/lid>" no texto pelo nome do participante (resolvido via grupo + contatos). */
async function resolveMentions(db: DB, channel: Channel, groupJid: string, body: string): Promise<string> {
  if (!/@\d{5,}/.test(body)) return body;

  // 1) Cache de participantes do grupo (LID → phone).
  let cached = groupPartsCache.get(groupJid);
  if (!cached || Date.now() - cached.at > 300000) {
    const info = await getProvider(channel).getGroupInfo?.(groupJid).catch(() => null);
    cached = { at: Date.now(), parts: info?.participants ?? [] };
    groupPartsCache.set(groupJid, cached);
  }

  // Mapa: qualquer forma de ID (lid, phone, lid parcial) → phone real.
  const toPhone = new Map<string, string>();
  for (const p of cached.parts) {
    if (p.lid) toPhone.set(p.lid, p.phone);
    if (p.phone) toPhone.set(p.phone, p.phone);
    // LIDs podem ter sufixos/prefixos — registra os últimos 10-15 dígitos também.
    if (p.lid && p.lid.length > 10) toPhone.set(p.lid.slice(-12), p.phone);
  }

  // 2) Nomes dos contatos.
  const phones = [...new Set([...toPhone.values()])];
  const names = new Map<string, string>();
  if (phones.length) {
    const { data: contacts } = await db.from("contacts").select("phone, name").in("phone", phones);
    for (const c of contacts ?? []) if (c.name) names.set(c.phone, c.name);
  }

  // 3) Pré-carrega nomes por author_lid de mensagens recentes deste grupo.
  const lidNames = new Map<string, string>();
  const { data: recentMsgs } = await db
    .from("messages")
    .select("author_lid, author_name")
    .not("author_lid", "is", null)
    .not("author_name", "is", null)
    .limit(200);
  for (const m of (recentMsgs ?? []) as { author_lid: string; author_name: string }[]) {
    if (m.author_lid && m.author_name) {
      lidNames.set(m.author_lid, m.author_name);
      // Match parcial (últimos dígitos).
      if (m.author_lid.length > 8) lidNames.set(m.author_lid.slice(-12), m.author_name);
    }
  }

  // 4) Substitui @digits pelo nome.
  return body.replace(/@(\d{5,})/g, (full, digits: string) => {
    // Tenta via participantes do grupo.
    const phone = toPhone.get(digits);
    if (phone) {
      const name = names.get(phone);
      if (name) return `@${name}`;
    }
    // Tenta via author_lid de mensagens (match exato e parcial).
    const fromLid = lidNames.get(digits) ?? lidNames.get(digits.slice(-12));
    if (fromLid) return `@${fromLid}`;
    // Tenta como telefone direto nos contatos.
    const fromPhone = names.get(digits);
    if (fromPhone) return `@${fromPhone}`;
    // Último recurso: mantém o original.
    return full;
  });
}

const MEDIA_TYPES = new Set(["image", "audio", "video", "document", "sticker"]);

// ── Opt-out LGPD (Guia §13: "opt-out fácil") ──
// Comandos curtos que o cliente envia para se descadastrar das mensagens promocionais.
// Comparamos contra o texto NORMALIZADO (sem acento, sem pontuação, minúsculo).
const OPT_OUT_KEYWORDS = new Set(["parar", "sair", "descadastrar", "cancelar", "stop", "pare"]);

const OPT_OUT_CONFIRMATION =
  "Pronto! Você não receberá mais nossas mensagens promocionais. Se mudar de ideia, é só falar comigo. 🌷";

/** Normaliza um texto para casar comandos: remove acentos/pontuação, baixa caixa e apara. */
function normalizeCommand(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // remove diacríticos (combining marks)
    .replace(/[^a-zA-Z\s]/g, " ") // remove pontuação/emojis
    .trim()
    .toLowerCase();
}

/**
 * Verifica se o horário atual (ajustado pelo tzOffset) está dentro de alguma faixa
 * do schedule da automação. Retorna true se schedule for null/undefined (sem restrição).
 */
function isWithinSchedule(schedule: unknown, tzOffset: number): boolean {
  if (!schedule || typeof schedule !== "object") return true;
  const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
  const now = new Date(Date.now() + tzOffset * 3600000);
  const dayKey = DAY_KEYS[now.getUTCDay()];
  const hhmm = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
  const ranges = (schedule as Record<string, unknown>)[dayKey];
  if (!Array.isArray(ranges) || ranges.length === 0) return false;
  return ranges.some(
    (r) => Array.isArray(r) && r.length === 2 && hhmm >= (r[0] as string) && hhmm <= (r[1] as string),
  );
}

/** Hash curto e estável para cache-busting da foto re-hospedada. */
function hashStr(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/**
 * Persiste mensagens recebidas via webhook: localiza o canal pelo external_id,
 * faz upsert do contato e da conversa em aberto, e grava a mensagem.
 * Usa o service client (ignora RLS) — só deve ser chamado por rotas de webhook.
 */
export async function persistInbound(messages: InboundMessage[]) {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const db = createServiceClient();

  for (const msg of messages) {
    if (!msg.channelExternalId || !msg.from) continue;

    // Conversas de grupo ficam fora da aplicação: o atendimento é 1:1 e os grupos do celular
    // da loja só geravam ruído na caixa de entrada e transcrição de áudio paga.
    if (msg.isGroup || String(msg.chatJid ?? "").endsWith("@g.us")) continue;

    const { data: channel } = await db
      .from("channels")
      .select("*")
      .eq("external_id", msg.channelExternalId)
      .maybeSingle();
    if (!channel) continue;

    // Reação: anexa o emoji à mensagem-alvo e segue (não cria mensagem nova).
    if (msg.reaction) {
      await applyReaction(db, msg.reaction.targetExternalId, msg.reaction.emoji, msg.authorName ?? "contato").catch(
        (e) => console.warn("reaction", (e as Error)?.message),
      );
      continue;
    }

    const org = channel.organization_id;
    const isGroup = !!msg.isGroup;
    const fromMe = !!msg.fromMe; // eco do próprio número (enviado pelo celular) → direção "out"

    // Dedup: ignora se já gravamos essa mensagem (mesmo external_id).
    if (msg.externalId) {
      const { data: dup } = await db.from("messages").select("id").eq("external_id", msg.externalId).limit(1).maybeSingle();
      if (dup) continue;
    }

    // Contato/grupo (upsert por organização + telefone/id).
    // Para mensagens fromMe (eco do celular) em 1:1, NÃO passamos nome —
    // o chat.name do webhook vem com o nome do DONO, não do contato.
    const contactName = (fromMe && !isGroup) ? null : (msg.contactName ?? null);
    const { data: contact } = await db
      .from("contacts")
      .upsert(
        {
          organization_id: org,
          phone: msg.from,
          name: contactName,
          is_group: isGroup,
        },
        { onConflict: "organization_id,phone", ignoreDuplicates: false },
      )
      .select("id, name, avatar_url, avatar_src, is_group")
      .single();

    // Nome e foto vêm no objeto `chat` do webhook (contato e grupo). Preenche o que faltar.
    // Não usa chatName em fromMe 1:1 (viria o nome do dono, não do contato).
    if (contact) {
      const patch: Record<string, unknown> = {};
      if (!contact.name && msg.chatName && !(fromMe && !isGroup)) patch.name = msg.chatName;
      if (isGroup && msg.chatJid) patch.chat_jid = msg.chatJid; // JID completo do grupo
      // Foto: re-hospeda no nosso Storage. "src" = caminho da URL do WhatsApp (sem query
      // de expiração) — muda quando a pessoa troca a foto → re-hospeda a nova.
      const srcKey = msg.chatPhoto ? msg.chatPhoto.split("?")[0] : null;
      const changed = srcKey && srcKey !== contact.avatar_src;
      if (changed && msg.chatPhoto) {
        const durable = await rehostImageUrl(db, org, contact.id, msg.chatPhoto).catch(() => null);
        if (durable) {
          patch.avatar_url = `${durable}?v=${hashStr(srcKey)}`; // cache-busting ao trocar
          patch.avatar_src = srcKey;
        }
      }
      if (Object.keys(patch).length) await db.from("contacts").update(patch).eq("id", contact.id);
    }

    // Configurações da org: lidas uma vez e reaproveitadas para schedule,
    // business_hours e close_command mais adiante.
    const { data: orgRow } = await db
      .from("organizations")
      .select("settings")
      .eq("id", org)
      .maybeSingle();
    const orgSettings = (orgRow?.settings ?? {}) as Record<string, unknown>;
    const tzOffset = (orgSettings.timezone_offset as number) ?? -3;

    // Automação ativa do canal (chatbot). Grupos não entram no bot.
    const { data: automation } = isGroup
      ? { data: null }
      : await db
          .from("automations")
          .select("id, flow, active, channel_id, integration_id, schedule")
          .eq("organization_id", org)
          .eq("active", true)
          .or(`channel_id.eq.${channel.id},channel_id.is.null`)
          .order("channel_id", { ascending: false, nullsFirst: false })
          .limit(1)
          .maybeSingle();

    // Verifica se a automação está dentro do horário configurado.
    // Se tiver schedule e a hora atual estiver fora, trata como sem automação.
    const automationActive = automation
      ? isWithinSchedule((automation as { schedule?: unknown }).schedule, tzOffset)
      : false;

    // Comando de TESTE: número da lista de teste manda "#zerar" (ou "#reset") e a
    // conversa dele é apagada; a próxima mensagem chega como cliente novo (menu etc.).
    const cmd = (msg.body ?? "").trim().toLowerCase();
    if (!fromMe && !isGroup && contact && (cmd === "#zerar" || cmd === "#reset") && (await isAiAllowed(db, org, msg.from))) {
      const { data: convs } = await db.from("conversations").select("id").eq("contact_id", contact.id);
      const ids = ((convs ?? []) as { id: string }[]).map((c) => c.id);
      if (ids.length) {
        await db.from("orders").update({ conversation_id: null }).in("conversation_id", ids);
        await db.from("messages").delete().in("conversation_id", ids);
        await db.from("conversations").delete().in("id", ids);
      }
      await getProvider(channel as Channel)
        .sendText({ to: msg.from, text: "Conversa zerada ✅ Pode mandar sua próxima mensagem como cliente novo." })
        .catch(() => {});
      continue;
    }

    // Conversa em aberto (reaproveita ou cria)
    let conversationId: string;
    let convStatus = "queued";
    let convBotNode: string | null = null;
    let convAiEnabled = true;
    let isNew = false;
    const { data: existing } = await db
      .from("conversations")
      .select("id, status, bot_node_id, ai_enabled")
      .eq("channel_id", channel.id)
      .eq("contact_id", contact!.id)
      // Continuidade: pega a ÚLTIMA conversa do contato em QUALQUER status (inclusive
      // encerrada). Um fio só por cliente — conversas encerradas são REABERTAS abaixo,
      // não duplicadas.
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existing) {
      conversationId = existing.id;
      convStatus = existing.status;
      convBotNode = existing.bot_node_id;
      convAiEnabled = (existing as { ai_enabled?: boolean }).ai_enabled !== false;

      // Volta pra IA: cliente escreve numa conversa que a equipe assumiu (open/queued/closed
      // ou IA desligada) mas que está PARADA há 12h+ (nenhuma msg em nenhuma direção).
      // Assim cliente antigo que retorna é atendido; atendimento humano em andamento fica intacto.
      const AI_RETURN_MS = Number(process.env.AI_RETURN_HOURS ?? 12) * 3_600_000;
      if (!fromMe && !isGroup && AI_RETURN_MS > 0 && automationActive && (convStatus !== "bot" || !convAiEnabled)) {
        const { data: lastAny } = await db
          .from("messages")
          .select("created_at")
          .eq("conversation_id", existing.id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        const lastMs = lastAny?.created_at ? new Date(lastAny.created_at as string).getTime() : 0;
        if (Date.now() - lastMs >= AI_RETURN_MS) {
          await db.from("conversations").update({ status: "bot", ai_enabled: true, closed_at: null }).eq("id", existing.id);
          convStatus = "bot";
          convAiEnabled = true;
        }
      }
    } else {
      isNew = true;
      convStatus = fromMe ? "open" : automationActive ? "bot" : "queued";
      const { data: conv, error: convErr } = await db
        .from("conversations")
        .insert({
          organization_id: org,
          channel_id: channel.id,
          contact_id: contact!.id,
          status: convStatus,
          bot_automation_id: automation?.id ?? null,
          last_message_at: new Date().toISOString(),
        })
        .select("id")
        .single();
      if (conv) {
        conversationId = conv.id;
      } else {
        // Duas mensagens do mesmo contato novo ao mesmo tempo: a outra já criou a conversa
        // (índice único por canal + contato). Usa a dela e segue como continuação.
        const { data: other } = await db
          .from("conversations")
          .select("id, status, bot_node_id, ai_enabled")
          .eq("channel_id", channel.id)
          .eq("contact_id", contact!.id)
          .limit(1)
          .maybeSingle();
        if (!other) {
          void logEvent("error", "inbound", `conversa NÃO criada: ${convErr?.message?.slice(0, 200) ?? "sem retorno"}`, { externalId: msg.externalId }, org);
          continue;
        }
        conversationId = other.id;
        convStatus = other.status;
        convBotNode = other.bot_node_id;
        convAiEnabled = other.ai_enabled !== false;
        isNew = false;
      }
    }

    // Mídia: baixa/descriptografa e re-hospeda; áudio ganha transcrição como corpo.
    let mediaUrl = msg.mediaUrl ?? null;
    let body = msg.body ?? null;
    if (MEDIA_TYPES.has(msg.contentType)) {
      const stored = await storeInboundMedia(db, channel as Channel, msg.externalId, msg.mediaUrl, msg.contentType).catch(() => ({}) as { url?: string; transcription?: string });
      if (stored.url) mediaUrl = stored.url;
      if (!body && stored.transcription) body = stored.transcription;
    }

    // Menções em grupo: troca "@<número>" pelo nome do participante.
    if (isGroup && body) {
      const gjid = msg.chatJid || `${msg.from}@g.us`;
      body = await resolveMentions(db, channel as Channel, gjid, body).catch(() => body);
    }

    // Citação: resolve trecho e AUTOR a partir da mensagem citada que já temos no banco
    // (o webhook só traz o LID do autor, sem nome).
    let replyExcerpt = msg.replyTo?.excerpt ?? null;
    let replyAuthor = msg.replyTo?.author ?? null;
    if (msg.replyTo?.externalId) {
      const t = msg.replyTo.externalId;
      const tail = t.includes(":") ? t.split(":").pop()! : t;
      const { data: q } = await db
        .from("messages")
        .select("author_name, direction, body, content_type")
        .or(`external_id.eq.${t},external_id.ilike.%${tail}`)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (q) {
        if (!replyExcerpt) replyExcerpt = q.body ?? (q.content_type !== "text" ? `[${q.content_type}]` : null);
        replyAuthor = q.author_name ?? (q.direction === "out" ? "Você" : contact?.name ?? null);
      }
    }

    const ins = await db.from("messages").insert({
      organization_id: org,
      conversation_id: conversationId,
      direction: fromMe ? "out" : "in",
      sender_type: fromMe ? "agent" : "contact",
      content_type: msg.contentType,
      body,
      media_url: mediaUrl,
      external_id: msg.externalId ?? null,
      author_name: fromMe ? null : msg.authorName ?? null,
      author_phone: fromMe ? null : msg.authorPhone ?? null,
      author_lid: fromMe ? null : msg.authorLid ?? null,
      reply_to_external: msg.replyTo?.externalId ?? null,
      reply_excerpt: replyExcerpt,
      reply_author: replyAuthor,
      status: fromMe ? "sent" : "delivered",
    }).select("created_at").single();
    if (ins.error) {
      // 23505 = a mesma mensagem já foi gravada por outra entrega do webhook (índice único).
      if (ins.error.code !== "23505") {
        void logEvent("error", "inbound", `mensagem recebida NÃO gravada: ${ins.error.message?.slice(0, 200)}`, {
          externalId: msg.externalId, contentType: msg.contentType, conversationId,
        }, org);
      }
      continue;
    }
    const inboundTs = ins.data?.created_at ?? null;
    if (msg.recuperada) {
      void logEvent("warn", "inbound", `mensagem recuperada pela varredura (webhook não chegou): ${msg.contentType}`, {
        externalId: msg.externalId, conversationId,
      }, org);
    }

    // Auto-enriquecimento do CRM: lead chegado pelo anúncio do Instagram (texto padrão
    // do guia §4.4). Só define origem_lead se ainda não houver (não sobrescreve).
    if (!fromMe && body) {
      const b = body.toLowerCase();
      if (b.includes("tenho interesse") || b.includes("anúncio") || b.includes("anuncio") || b.includes("queria mais informa") || b.includes("respondeu ao seu")) {
        await db.from("contacts").update({ origem_lead: "instagram" }).eq("id", contact!.id).is("origem_lead", null).catch(() => {});
      }
    }

    await db
      .from("conversations")
      .update({ last_message_at: new Date().toISOString(), inactivity_warned_at: null })
      .eq("id", conversationId);

    // Equipe respondeu pelo CELULAR da loja (fromMe que não saiu da plataforma):
    // humano assumiu → a IA para nesta conversa, igual ao botão "Assumir".
    // Ignora o que chega até 15s depois da última msg do cliente: é a saudação/ausência
    // automática do WhatsApp Business, que o celular dispara sozinho.
    if (fromMe && !isGroup && !msg.sentByApi && convAiEnabled) {
      const { data: lastIn } = await db
        .from("messages")
        .select("created_at")
        .eq("conversation_id", conversationId)
        .eq("direction", "in")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const lastInMs = lastIn?.created_at ? new Date(lastIn.created_at as string).getTime() : 0;
      // Sem msg do cliente ainda: a saudação pode chegar antes da própria msg dele (corrida de webhooks).
      const isAutoReply = lastInMs === 0 || Date.now() - lastInMs < 15_000;
      if (!isAutoReply) {
        await db.from("conversations").update({ ai_enabled: false, status: "open" }).eq("id", conversationId);
        convAiEnabled = false;
        convStatus = "open";
      }
    }

    // Chegou atrasada (varredura ou reentrega minutos depois): o cliente já seguiu a conversa.
    // Responder agora (IA, boas-vindas, fila, pesquisa) seria fora de hora; fica só registrada.
    const msgMs = timestampMs(msg.timestamp);
    if (msg.recuperada || (!fromMe && Number.isFinite(msgMs) && Date.now() - msgMs > STALE_MS)) continue;

    // ====== CSAT: captura nota se aguardando satisfação ======
    if (!fromMe && !isGroup && existing?.status === "closed") {
      const { data: awaitingConv } = await db
        .from("conversations")
        .select("awaiting_satisfaction, survey_id")
        .eq("id", conversationId)
        .maybeSingle();
      if (awaitingConv?.awaiting_satisfaction && body) {
        const note = parseInt(body.trim(), 10);
        if (note >= 1 && note <= 5) {
          await db.from("conversations").update({
            satisfaction: note,
            awaiting_satisfaction: false,
          }).eq("id", conversationId);
          // Mensagem de agradecimento
          const thanks = "Obrigado pela sua avaliação! Ficamos felizes em poder ajudar.";
          const to = isGroup ? `${msg.from}@g.us` : msg.from;
          await getProvider(channel as Channel).sendText({ to, text: thanks }).catch(() => {});
          await db.from("messages").insert({
            organization_id: org, conversation_id: conversationId,
            direction: "out", sender_type: "system", content_type: "text",
            body: thanks, status: "sent",
          });
          continue; // não precisa processar mais nada
        }
      }
    }

    // ====== Continuidade: reabre a MESMA conversa encerrada (não fragmenta) ======
    // Mensagem nova do cliente numa conversa encerrada (e que NÃO era resposta de pesquisa
    // de satisfação — essa já deu 'continue' acima) reabre a mesma conversa em vez de criar
    // outra. Mantém um único fio por contato.
    if (!fromMe && convStatus === "closed") {
      convStatus = automationActive ? "bot" : "queued";
      await db.from("conversations").update({ status: convStatus, closed_at: null }).eq("id", conversationId);
    }

    // ====== Mensagens automáticas por evento ======
    if (!fromMe && !isGroup) {
      const autoSend = async (event: string) => {
        const { data: am } = await db.from("auto_messages")
          .select("body").eq("organization_id", org).eq("event", event).eq("active", true)
          .or(`channel_id.eq.${channel.id},channel_id.is.null`)
          .limit(1).maybeSingle();
        if (am?.body) {
          await getProvider(channel as Channel).sendText({ to: msg.from, text: am.body }).catch(() => {});
          await db.from("messages").insert({
            organization_id: org, conversation_id: conversationId,
            direction: "out", sender_type: "system", content_type: "text",
            body: am.body, status: "sent",
          });
        }
        return !!am?.body;
      };

      if (isNew) {
        // Horário de atendimento: checa se estamos fora do horário
        const { data: hours } = await db.from("business_hours")
          .select("day_of_week, start_time, end_time, active")
          .eq("organization_id", org)
          .eq("active", true);
        if (hours && hours.length > 0) {
          const now = new Date(Date.now() + tzOffset * 3600000);
          const dow = now.getUTCDay();
          const hhmm = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
          const todayHours = hours.filter((h: { day_of_week: number }) => h.day_of_week === dow);
          const inHours = todayHours.some((h: { start_time: string; end_time: string }) => hhmm >= h.start_time && hhmm <= h.end_time);
          if (!inHours) {
            await autoSend("out_of_hours");
          }
        }
        // Boas-vindas (welcome) — só na 1ª msg da conversa
        await autoSend("welcome");
      }

      // Ausência (away) — se o atendente atribuído está offline
      if (existing && convStatus === "open" && existing.status === "open") {
        const { data: assignedConv } = await db.from("conversations")
          .select("assigned_user_id").eq("id", conversationId).maybeSingle();
        if (assignedConv?.assigned_user_id) {
          const { data: agent } = await db.from("profiles")
            .select("status").eq("id", assignedConv.assigned_user_id).maybeSingle();
          if (agent?.status === "offline") {
            await autoSend("away");
          }
        }
      }

      // Fila de espera (queue_wait) — se conversa está em espera
      if (convStatus === "queued") {
        await autoSend("queue_wait");
      }
    }

    // ====== Comando para encerrar (cliente envia palavra-chave) ======
    if (!fromMe && !isGroup && body && (convStatus === "open" || convStatus === "queued")) {
      const closeCmd = String(orgSettings.close_command ?? "").trim();
      if (closeCmd) {
        const keywords = closeCmd.split(",").map((k) => k.trim().toLowerCase()).filter(Boolean);
        if (keywords.some((k) => body!.toLowerCase().includes(k))) {
          const closeMsg = String(orgSettings.close_command_message ?? "").trim();
          if (closeMsg) {
            await getProvider(channel as Channel).sendText({ to: msg.from, text: closeMsg }).catch(() => {});
            await db.from("messages").insert({
              organization_id: org, conversation_id: conversationId,
              direction: "out", sender_type: "system", content_type: "text",
              body: closeMsg, status: "sent",
            });
          }
          await db.from("conversations").update({ status: "closed", closed_at: new Date().toISOString() }).eq("id", conversationId);
          continue;
        }
      }
    }

    // ====== Opt-out LGPD (Guia §13: "opt-out fácil") ======
    // ANTES de acionar a IA, verificamos se a mensagem do cliente é um comando de
    // descadastro ("PARAR", "SAIR", "STOP"...). Sendo, desligamos o consentimento de
    // marketing, registramos no consent_log, confirmamos ao cliente e NÃO acionamos o
    // chatbot para esta mensagem. Só vale para mensagens recebidas em 1:1 (não grupos,
    // não ecos do próprio número) e quando o texto NORMALIZADO é exatamente uma das
    // palavras-chave — assim "quero cancelar meu pedido" não dispara o opt-out.
    if (!fromMe && !isGroup && body && OPT_OUT_KEYWORDS.has(normalizeCommand(body))) {
      try {
        // 1) Desliga o consentimento de marketing do contato.
        await db.from("contacts")
          .update({ consentimento_marketing: false, updated_at: new Date().toISOString() })
          .eq("id", contact!.id)
          .eq("organization_id", org);

        // 2) Registra o opt-out (trilha de auditoria LGPD).
        await db.from("consent_log").insert({
          organization_id: org,
          contact_id: contact!.id,
          tipo: "opt_out",
          canal: "whatsapp",
          mensagem_ref: conversationId,
        }).catch(() => {});

        // 3) Confirma ao cliente pelo mesmo canal e grava a saída em messages.
        await getProvider(channel as Channel).sendText({ to: msg.from, text: OPT_OUT_CONFIRMATION }).catch(() => {});
        await db.from("messages").insert({
          organization_id: org,
          conversation_id: conversationId,
          direction: "out",
          sender_type: "system",
          content_type: "text",
          body: OPT_OUT_CONFIRMATION,
          status: "sent",
        });

        void logEvent("info", "optout", "Cliente solicitou opt-out de marketing", { conversationId, contactId: contact!.id }, org);
      } catch (e) {
        // Falha no opt-out não pode quebrar o restante do webhook.
        void logEvent("error", "optout", `Falha ao processar opt-out: ${(e as Error)?.message ?? e}`, { conversationId }, org);
      }
      // Em qualquer caso, NÃO acionamos a IA para um comando de descadastro.
      continue;
    }

    // ====== MENU DE ENTRADA: IA (Ella) ou atendente humano ======
    // No 1º contato oferecemos a escolha. Se o cliente escolher humano, vai pra fila
    // com uma mensagem que JÁ define a expectativa de tempo (tira a ansiedade).
    // Rollout por allowlist: número fora da lista não vê NADA da Ella (nem o menu);
    // a conversa só fica registrada para a equipe atender.
    let iaLiberada = true;
    if (!fromMe && !isGroup) {
      const ag = await getAiAgent(db, org, channel.id);
      if (ag?.restrictToAllowlist && !(await isAiAllowed(db, org, msg.from))) iaLiberada = false;
      // Equipe/família da loja escrevendo no número da loja: a IA fica quieta.
      if (isAiIgnored(ag, msg.from)) iaLiberada = false;
      // Resposta automática do outro lado (ausência, "agradecemos seu contato"): registra e segue sem IA.
      if (iaLiberada && isAutoReplyText(body)) {
        iaLiberada = false;
        void logEvent("info", "ia", "Resposta automática do contato: IA não respondeu", { conversationId, trecho: (body ?? "").slice(0, 120) }, org);
      }
    }
    if (!fromMe && !isGroup && iaLiberada) {
      // Menu em TEXTO (canal sem botões): o cliente responde digitando "1"/"2" ou o nome da opção.
      // Só vale quando a ÚLTIMA mensagem enviada foi o próprio menu (escolha pendente).
      if (!msg.buttonId && !isNew && msg.contentType !== "image") {
        const resp = (msg.body ?? "").trim().toLowerCase();
        if (resp && resp.length <= 40) {
          const { data: ultimaOut } = await db
            .from("messages")
            .select("body, sender_type")
            .eq("conversation_id", conversationId)
            .eq("direction", "out")
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          const menuPendente = ultimaOut?.sender_type === "bot" && (ultimaOut.body ?? "").trim().endsWith("Como prefere?");
          if (menuPendente) {
            if (/^2\D{0,4}$/.test(resp) || /\b(atendente|aguardar|aguardo|humano|humana|pessoa|equipe)\b/.test(resp)) msg.buttonId = "menu:humano";
            else if (/^1\D{0,4}$/.test(resp) || /\b(ia|ella|virtual)\b/.test(resp)) msg.buttonId = "menu:ia";
          }
        }
      }
      if (msg.buttonId === "menu:humano") {
        await db.from("conversations").update({ status: "queued", ai_enabled: false }).eq("id", conversationId);
        const espera = "Combinado! Já te coloquei na fila 🌷 Com o movimento de fim de ano pode demorar um pouquinho, mas logo alguém te chama.";
        await getProvider(channel as Channel).sendText({ to: msg.from, text: espera }).catch(() => {});
        await db.from("messages").insert({
          organization_id: org, conversation_id: conversationId,
          direction: "out", sender_type: "system", content_type: "text", body: espera, status: "sent",
        });
        continue; // escolheu humano → não aciona a IA
      }
      if (msg.buttonId === "menu:ia") {
        // Escolheu a Ella: garante modo IA e segue para o fluxo do chatbot abaixo.
        await db.from("conversations").update({ status: "bot", ai_enabled: true }).eq("id", conversationId);
        convStatus = "bot";
        convAiEnabled = true;
      }
      // 16/12: o menu de escolha saiu a pedido da loja (quase todos escolhiam atendente).
      // No 1º contato a Ella atende direto e transfere no impasse ou quando pedem uma pessoa.
      // O tratamento de "1"/"2" acima fica só para quem recebeu o menu antes da mudança.
    }

    // Chatbot: roda só em mensagens recebidas (não nos ecos do próprio número) e
    // apenas quando a automação está dentro do horário configurado.
    if (automationActive && iaLiberada && !isGroup && !fromMe && convAiEnabled && (convStatus === "bot" || isNew)) {
      // "Digitando…" (e marca como lida na oficial) já no começo, pra humanizar a espera
      // do debounce + geração da resposta. Best-effort, nunca bloqueia o fluxo.
      const typer = getProvider(channel as Channel);
      if (typer.sendTyping) await typer.sendTyping(msg.from, msg.externalId).catch(() => {});

      // Buffer de mensagens (debounce): se o contato envia várias mensagens em
      // sequência ("Oi", "Boa tarde"...), espera alguns segundos e processa só a
      // ÚLTIMA. Assim o bot responde uma única vez, com todo o contexto da rajada
      // (a IA lê o histórico completo do banco, então enxerga todas as mensagens).
      const DEBOUNCE_MS = Number(process.env.BOT_DEBOUNCE_MS ?? 8000);
      let botNode = convBotNode;
      if (DEBOUNCE_MS > 0 && inboundTs) {
        await new Promise((res) => setTimeout(res, DEBOUNCE_MS));
        const { data: newer } = await db
          .from("messages")
          .select("id")
          .eq("conversation_id", conversationId)
          .eq("direction", "in")
          .gt("created_at", inboundTs)
          .limit(1)
          .maybeSingle();
        if (newer) continue; // chegou mensagem mais nova: ela processa a rajada
        // Re-checa o estado atual: se um humano assumiu durante a espera, não responde.
        const { data: fresh } = await db
          .from("conversations")
          .select("status, bot_node_id")
          .eq("id", conversationId)
          .maybeSingle();
        // Humano assumiu durante a espera (vale também para cliente novo).
        if (fresh && fresh.status !== "bot") continue;
        botNode = fresh?.bot_node_id ?? convBotNode;
      }
      await runExclusive(conversationId, async () => {
        // Estado relido dentro da trava: pode ter mudado enquanto esperava a vez.
        const { data: cur } = await db
          .from("conversations")
          .select("status, bot_node_id, ai_enabled")
          .eq("id", conversationId)
          .maybeSingle();
        if (cur && (cur.status !== "bot" || cur.ai_enabled === false)) return;
        // A Ella já respondeu depois desta mensagem: outro turno da rajada atendeu.
        if (inboundTs) {
          const { data: answered } = await db
            .from("messages")
            .select("id")
            .eq("conversation_id", conversationId)
            .eq("direction", "out")
            .eq("sender_type", "bot")
            .gt("created_at", inboundTs)
            .limit(1)
            .maybeSingle();
          if (answered) return;
        }
        const r = await runChatbot(
          db,
          channel as Channel,
          { id: conversationId, organization_id: org, channel_id: channel.id, contact_phone: msg.from, contact_name: contact?.name ?? null, is_group: isGroup, bot_node_id: cur?.bot_node_id ?? botNode },
          automation as { id: string; flow: { nodes: never[]; edges: never[] }; integration_id?: string | null },
          body ?? "",
        ).catch((e) => {
          console.warn("chatbot", (e as Error)?.message);
          void logEvent("error", "chatbot", `Falha no chatbot: ${(e as Error)?.message ?? e}`, { conversationId }, org);
          return null;
        });
        if (r === "queued") await db.from("conversations").update({ status: "queued" }).eq("id", conversationId);
      });
    }
  }
}

const STATUS_RANK: Record<string, number> = { pending: 0, sent: 1, delivered: 2, read: 3, failed: 0 };

/** Aplica atualizações de status (entregue/lido) às mensagens enviadas, só "subindo" o nível. */
export async function persistStatusUpdates(updates: { externalId: string; status: "sent" | "delivered" | "read" }[]) {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY || !updates.length) return;
  const db = createServiceClient();
  for (const u of updates) {
    const tail = u.externalId.includes(":") ? u.externalId.split(":").pop()! : u.externalId;
    const { data: msg } = await db
      .from("messages")
      .select("id, status")
      .eq("direction", "out")
      .or(`external_id.eq.${u.externalId},external_id.ilike.%${tail}`)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!msg) continue;
    if ((STATUS_RANK[u.status] ?? 0) > (STATUS_RANK[msg.status] ?? 0)) {
      await db.from("messages").update({ status: u.status }).eq("id", msg.id);
    }
  }
}

type Reaction = { emoji: string; by: string };

/** Anexa (ou remove, se emoji vazio) uma reação à mensagem-alvo, casando pelo id externo. */
async function applyReaction(db: DB, targetExternalId: string, emoji: string, by: string) {
  if (!targetExternalId) return;
  const tail = targetExternalId.includes(":") ? targetExternalId.split(":").pop()! : targetExternalId;
  const { data: msg } = await db
    .from("messages")
    .select("id, reactions")
    .or(`external_id.eq.${targetExternalId},external_id.ilike.%${tail}`)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!msg) return;
  const current: Reaction[] = Array.isArray(msg.reactions) ? (msg.reactions as Reaction[]) : [];
  const without = current.filter((r) => r.by !== by);
  const next = emoji ? [...without, { emoji, by }] : without;
  await db.from("messages").update({ reactions: next }).eq("id", msg.id);
}

type DB = ReturnType<typeof createServiceClient>;
