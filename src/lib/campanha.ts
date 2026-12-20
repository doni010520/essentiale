import { createServiceClient } from "@/lib/supabase/server";
import { ZernioProvider } from "@/lib/whatsapp/zernio";
import type { Channel } from "@/lib/types";

// Disparo de campanha por modelo aprovado. Sai sozinho quando a Meta aprova o modelo
// (evento da Zernio) e também pelo agendador, que cobre a janela de horário.
// Cada contato é reservado no banco antes do envio (pending -> sending), então duas
// execuções ao mesmo tempo nunca mandam duas vezes para a mesma pessoa.

type Db = ReturnType<typeof createServiceClient>;
const rodando = new Set<string>();

function horaBrasilia(): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", hour12: false }).format(new Date())) % 24;
}

async function log(db: Db, org: string, level: string, message: string, meta: Record<string, unknown> = {}) {
  await db.from("app_logs").insert({ level, source: "campanha", organization_id: org, message, meta });
}

export async function dispararCampanha(db: Db, slug: string): Promise<Record<string, unknown>> {
  if (rodando.has(slug)) return { ok: true, motivo: "já em execução" };
  rodando.add(slug);
  try {
    const { data: camp } = await db.from("disparos").select("*").eq("slug", slug).maybeSingle();
    if (!camp || !camp.active) return { ok: true, motivo: "campanha inativa" };
    const { count: pendentes } = await db.from("disparo_envios").select("id", { count: "exact", head: true }).eq("campaign", slug).eq("status", "pending");
    if (!pendentes) return { ok: true, motivo: "nada pendente" };
    const hora = horaBrasilia();
    if (hora < camp.hour_start || hora >= camp.hour_end) return { ok: true, motivo: "fora do horário de envio", pendentes };

    const { data: canal } = await db.from("channels").select("*").eq("id", camp.channel_id).maybeSingle();
    if (!canal) return { ok: false, motivo: "canal não encontrado" };
    const zernio = new ZernioProvider(canal as Channel);
    const modelos = await zernio.listTemplates();
    const aceitos = camp.templates as string[];
    const aprovado = (n: string | null | undefined) => (n ? modelos.find((m) => m.name === n && m.status === "APPROVED") : undefined);
    // Quem tem primeiro nome recebe o modelo com nome; empresas e nomes incertos, o modelo sem nome.
    const comNome = aprovado(camp.template_nome as string | null);
    const semNome = aceitos.map((n) => aprovado(n)).find(Boolean);
    if (!comNome && !semNome) return { ok: true, motivo: "modelo ainda não aprovado", status: modelos.filter((m) => aceitos.includes(m.name) || m.name === camp.template_nome), pendentes };

    if (!camp.started_at) await db.from("disparos").update({ started_at: new Date().toISOString() }).eq("slug", slug);
    await log(db, camp.organization_id, "info", `Disparo iniciado: ${slug}`, { comNome: comNome?.name ?? null, semNome: semNome?.name ?? null, pendentes });

    const { data: fila } = await db.from("disparo_envios").select("id, phone, first_name").eq("campaign", slug).eq("status", "pending").order("ord");
    let enviados = 0, falhas = 0, seguidas = 0;
    for (const item of fila ?? []) {
      // Sai pelo que estiver aprovado: com nome para quem tem primeiro nome, senão o modelo sem nome.
      const nome = (item.first_name as string | null)?.trim();
      const primeiro = nome && comNome ? nome : undefined;
      const modelo = primeiro ? comNome : semNome;
      if (!modelo) continue; // sem primeiro nome e só o modelo com nome aprovado: fica pendente
      // Reserva: só segue quem conseguiu trocar pending -> sending.
      const { data: meu } = await db.from("disparo_envios").update({ status: "sending", template: modelo.name }).eq("id", item.id).eq("status", "pending").select("id");
      if (!meu?.length) continue;
      try {
        const r = await zernio.sendTemplate({ to: item.phone, name: modelo.name, language: modelo.language || "pt_BR", components: primeiro ? [primeiro] : undefined });
        await db.from("disparo_envios").update({ status: "sent", message_id: r.externalId ?? null, sent_at: new Date().toISOString() }).eq("id", item.id);
        enviados++; seguidas = 0;
      } catch (e) {
        await db.from("disparo_envios").update({ status: "failed", error: String((e as Error).message ?? e).slice(0, 500), failed_at: new Date().toISOString() }).eq("id", item.id);
        falhas++; seguidas++;
        // Três falhas seguidas indicam problema da conta (pagamento, limite, bloqueio): para e avisa.
        if (seguidas >= 3) {
          await db.from("disparos").update({ active: false }).eq("slug", slug);
          await log(db, camp.organization_id, "error", `Disparo interrompido após 3 falhas seguidas: ${slug}`, { enviados, falhas, erro: String((e as Error).message ?? e).slice(0, 500) });
          return { ok: false, motivo: "interrompido por falhas seguidas", enviados, falhas };
        }
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    const { count: resto } = await db.from("disparo_envios").select("id", { count: "exact", head: true }).eq("campaign", slug).eq("status", "pending");
    if (!resto) await db.from("disparos").update({ finished_at: new Date().toISOString() }).eq("slug", slug);
    await log(db, camp.organization_id, "info", `Disparo concluído: ${slug}`, { enviados, falhas, pendentes: resto ?? 0 });
    return { ok: true, enviados, falhas, pendentes: resto ?? 0 };
  } finally {
    rodando.delete(slug);
  }
}

/** Entrega, leitura e falha de cada mensagem do disparo (eventos da Zernio). */
export async function registrarStatusCampanha(db: Db, evento: string, payload: Record<string, unknown>) {
  const campo = evento === "message.delivered" ? "delivered_at" : evento === "message.read" ? "read_at" : evento === "message.failed" ? "failed_at" : null;
  if (!campo) return;
  const m = (payload.message ?? {}) as { id?: string; platformMessageId?: string | null; error?: unknown };
  const ids = [m.id, m.platformMessageId].filter((v): v is string => !!v);
  if (!ids.length) return;
  const mudanca: Record<string, unknown> = { [campo]: new Date().toISOString() };
  if (campo === "failed_at") { mudanca.status = "failed"; mudanca.error = JSON.stringify(m.error ?? payload.error ?? "falha informada pela Meta").slice(0, 500); }
  await db.from("disparo_envios").update(mudanca).in("message_id", ids);
}

export async function campanhasAtivas(db: Db): Promise<string[]> {
  const { data } = await db.from("disparos").select("slug").eq("active", true).is("finished_at", null);
  return ((data ?? []) as { slug: string }[]).map((c) => c.slug);
}
