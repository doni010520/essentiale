import "server-only";
import { createServiceClient } from "@/lib/supabase/server";
import { logEvent } from "@/lib/log";
import type { Channel } from "@/lib/types";
import { getProvider } from "@/lib/whatsapp";
import { UazapiProvider } from "@/lib/whatsapp/uazapi";

// Vigia da operação: avisa quando a Ella transfere, quando um cliente espera na fila e quando
// o canal do WhatsApp cai. Configuração em organizations.settings:
//   notify:   { to: ["5581..."|"...@g.us"], uazapi_token?: "...", fila_min?: 15 }  (transferência e fila)
//   watchdog: { to: "...@g.us"|"5581...",  uazapi_token: "..." }                  (canal caído)
// Sem destino configurado, o aviso fica só em app_logs.

type Db = ReturnType<typeof createServiceClient>;
type Destino = { to?: string[] | string; uazapi_token?: string; fila_min?: number };

async function settingsDaOrg(db: Db, org: string): Promise<Record<string, unknown>> {
  const { data } = await db.from("organizations").select("settings").eq("id", org).maybeSingle();
  return ((data?.settings ?? {}) as Record<string, unknown>);
}

/** Manda o aviso para os destinos configurados (instância uazapi própria do aviso ou o canal da loja). */
async function enviar(db: Db, org: string, destino: Destino | undefined, texto: string): Promise<boolean> {
  const lista = Array.isArray(destino?.to) ? destino!.to : destino?.to ? [destino.to] : [];
  if (!lista.length) return false;
  let provider: { sendText: (p: { to: string; text: string }) => Promise<unknown> } | null = null;
  if (destino?.uazapi_token) {
    provider = new UazapiProvider({ credentials: { token: destino.uazapi_token } } as unknown as Channel);
  } else {
    const { data: canal } = await db.from("channels").select("*").eq("organization_id", org).eq("status", "connected").limit(1).maybeSingle();
    if (canal) provider = getProvider(canal as Channel);
  }
  if (!provider) return false;
  let ok = false;
  for (const to of lista) {
    try {
      await provider.sendText({ to, text: texto });
      ok = true;
    } catch (e) {
      void logEvent("warn", "vigia", `aviso não saiu para ${to}: ${(e as Error)?.message?.slice(0, 200)}`, {}, org);
    }
  }
  return ok;
}

async function dadosDaConversa(db: Db, convId: string) {
  const { data: conv } = await db.from("conversations").select("contact_id").eq("id", convId).maybeSingle();
  const { data: ct } = conv?.contact_id
    ? await db.from("contacts").select("name, phone").eq("id", conv.contact_id).maybeSingle()
    : { data: null };
  const { data: ultima } = await db.from("messages").select("body, content_type").eq("conversation_id", convId).eq("direction", "in")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  const nome = (ct?.name as string | null) || "Cliente sem nome";
  const fone = String(ct?.phone ?? "");
  const trecho = (ultima?.body as string | null)?.trim() || (ultima ? `[${ultima.content_type}]` : "");
  return { nome, fone, trecho: trecho.length > 160 ? `${trecho.slice(0, 157)}...` : trecho };
}

/** A Ella transferiu: avisa a equipe com quem é o cliente, o motivo e a última mensagem. */
export async function avisarTransferencia(db: Db, org: string, convId: string, destino: string, motivo?: string) {
  const { nome, fone, trecho } = await dadosDaConversa(db, convId);
  const texto = [
    "*A Ella passou um atendimento para a equipe*",
    `Cliente: ${nome}${fone ? ` (${fone})` : ""}`,
    `Setor: ${destino}`,
    motivo ? `Motivo: ${motivo}` : "",
    trecho ? `Última mensagem: "${trecho}"` : "",
  ].filter(Boolean).join("\n");
  const cfg = (await settingsDaOrg(db, org)).notify as Destino | undefined;
  const saiu = await enviar(db, org, cfg, texto);
  void logEvent("info", "vigia", `transferência para ${destino}: ${nome}`, { conversationId: convId, motivo: motivo ?? null, avisou: saiu }, org);
}

/** Cliente na fila sem resposta há mais de `fila_min` minutos (padrão 15): um aviso por espera. */
async function vigiarFila(db: Db) {
  const { data: orgs } = await db.from("organizations").select("id, settings");
  for (const o of (orgs ?? []) as { id: string; settings: Record<string, unknown> | null }[]) {
    const cfg = (o.settings?.notify ?? {}) as Destino;
    const minutos = Number(cfg.fila_min ?? 15);
    const limite = new Date(Date.now() - minutos * 60_000).toISOString();
    const { data: convs } = await db.from("conversations").select("id, fila_avisada_em")
      .eq("organization_id", o.id).eq("status", "queued").lt("last_message_at", limite).limit(50);
    for (const c of (convs ?? []) as { id: string; fila_avisada_em: string | null }[]) {
      const { data: ult } = await db.from("messages").select("direction, created_at").eq("conversation_id", c.id)
        .eq("is_internal", false).order("created_at", { ascending: false }).limit(1).maybeSingle();
      // Só quando quem deve resposta é a loja, e uma vez por espera.
      if (!ult || ult.direction !== "in") continue;
      if (c.fila_avisada_em && c.fila_avisada_em >= (ult.created_at as string)) continue;
      // Esperas muito antigas (mais de 2 dias) não geram aviso: já estão no painel.
      if (Date.now() - new Date(ult.created_at as string).getTime() > 2 * 86_400_000) continue;
      const espera = Math.round((Date.now() - new Date(ult.created_at as string).getTime()) / 60_000);
      const { nome, fone, trecho } = await dadosDaConversa(db, c.id);
      const texto = [
        `*Cliente esperando resposta há ${espera} min*`,
        `Cliente: ${nome}${fone ? ` (${fone})` : ""}`,
        trecho ? `Última mensagem: "${trecho}"` : "",
      ].filter(Boolean).join("\n");
      const saiu = await enviar(db, o.id, cfg, texto);
      await db.from("conversations").update({ fila_avisada_em: new Date().toISOString() }).eq("id", c.id);
      void logEvent("warn", "vigia", `cliente esperando na fila há ${espera} min: ${nome}`, { conversationId: c.id, avisou: saiu }, o.id);
    }
  }
}

// Estado do canal entre passadas (processo único). Aviso só na virada: caiu ou voltou.
const estadoCanal = new Map<string, { status: string; seguidas: number; avisado: boolean }>();

async function vigiarCanais(db: Db) {
  const { data: canais } = await db.from("channels").select("*").not("external_id", "is", null);
  for (const canal of (canais ?? []) as Channel[]) {
    let status: string;
    try {
      status = (await getProvider(canal).status?.()) ?? "connected";
    } catch {
      status = "error";
    }
    const ant = estadoCanal.get(canal.id) ?? { status: "connected", seguidas: 0, avisado: false };
    const caido = status !== "connected";
    const seguidas = caido ? ant.seguidas + 1 : 0;
    const cfg = (await settingsDaOrg(db, canal.organization_id)).watchdog as Destino | undefined;
    // Duas passadas seguidas fora do ar (6 min) evitam alarme por oscilação.
    if (caido && seguidas >= 2 && !ant.avisado) {
      const texto = `*Canal ${canal.name} fora do ar* (${status}). A Ella está sem receber e responder mensagens por esse número.`;
      await enviar(db, canal.organization_id, cfg, texto);
      void logEvent("error", "vigia", `canal ${canal.name} fora do ar (${status})`, { channelId: canal.id }, canal.organization_id);
      estadoCanal.set(canal.id, { status, seguidas, avisado: true });
      continue;
    }
    if (!caido && ant.avisado) {
      await enviar(db, canal.organization_id, cfg, `*Canal ${canal.name} voltou* e está recebendo mensagens de novo.`);
      void logEvent("info", "vigia", `canal ${canal.name} voltou`, { channelId: canal.id }, canal.organization_id);
    }
    estadoCanal.set(canal.id, { status, seguidas, avisado: caido ? ant.avisado : false });
  }
}

/**
 * Encerra sem mandar nada ao cliente as conversas paradas há 48h (em andamento ou com a Ella).
 * Ninguém encerra pelo painel (a equipe responde pelo celular), então sem isso "em andamento"
 * acumulava conversas de semanas. Se o cliente escrever de novo, a mesma conversa reabre.
 * Na fila só fica quem mandou a última mensagem e não teve resposta.
 */
async function encerrarParadas(db: Db) {
  const limite = new Date(Date.now() - 48 * 3_600_000).toISOString();
  const { data } = await db.from("conversations").update({ status: "closed", closed_at: new Date().toISOString() })
    .in("status", ["open", "bot"]).lt("last_message_at", limite).select("id, organization_id");
  let n = (data ?? []).length;
  // Na fila parada há 48h: encerra quando a loja mandou a última mensagem (já respondeu)
  // ou quando é grupo (entrou antes de os grupos saírem da aplicação).
  const { data: fila } = await db.from("conversations").select("id, contact_id").eq("status", "queued").lt("last_message_at", limite).limit(200);
  for (const c of (fila ?? []) as { id: string; contact_id: string }[]) {
    const { data: ult } = await db.from("messages").select("direction").eq("conversation_id", c.id)
      .eq("is_internal", false).order("created_at", { ascending: false }).limit(1).maybeSingle();
    const { data: ct } = await db.from("contacts").select("is_group, phone").eq("id", c.contact_id).maybeSingle();
    const grupo = !!ct?.is_group || String(ct?.phone ?? "").length >= 15;
    if (ult?.direction === "out" || grupo) {
      await db.from("conversations").update({ status: "closed", closed_at: new Date().toISOString() }).eq("id", c.id);
      n++;
    }
  }
  if (n) void logEvent("info", "vigia", `${n} conversas paradas há 48h encerradas sem mensagem ao cliente`, {});
}

let ultimoSinal = 0;

/** Uma passada do vigia (chamada a cada 3 min pelo instrumentation). */
export async function rodarVigia() {
  const db = createServiceClient();
  // Sinal de vida a cada hora: mostra em app_logs que o vigia está rodando e o estado dos canais.
  if (Date.now() - ultimoSinal >= 3_600_000) {
    ultimoSinal = Date.now();
    const canais = [...estadoCanal.values()].map((c) => c.status);
    void logEvent("info", "vigia", `vigia rodando (${canais.length ? canais.join(", ") : "primeira passada"})`, {});
  }
  const tarefas: [string, () => Promise<unknown>][] = [
    ["canais", () => vigiarCanais(db)],
    ["fila", () => vigiarFila(db)],
    ["encerrar paradas", () => encerrarParadas(db)],
    ["varredura", async () => (await import("@/lib/whatsapp/varredura")).recuperarMensagensPerdidas()],
  ];
  for (const [nome, fn] of tarefas) {
    try {
      await fn();
    } catch (e) {
      void logEvent("warn", "vigia", `tarefa ${nome} falhou: ${(e as Error)?.message?.slice(0, 200)}`, {});
    }
  }
}
