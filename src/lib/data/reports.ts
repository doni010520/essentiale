import { createClient } from "@/lib/supabase/server";
import { PREVIEW_MODE } from "@/lib/mock";

export interface ReportData {
  totals: { all: number; open: number; queued: number; bot: number; closed: number };
  byDay: { date: string; total: number }[];
  byStatus: { name: string; value: number }[];
  byChannel: { name: string; value: number }[];
  byDepartment: { name: string; value: number }[];
}

export interface AgentReport { name: string; total: number; open: number; closed: number }
export interface ClientReport { name: string; phone: string; total: number; last: string | null }
export interface CsatReport { survey: string; avg: number; count: number; distribution: { note: number; count: number }[] }

const STATUS_LABEL: Record<string, string> = {
  open: "Em andamento", queued: "Em espera", bot: "Na automação", closed: "Encerrados",
};

function mockReport(): ReportData {
  const byDay = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(Date.now() - (13 - i) * 86400000);
    return { date: `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`, total: 20 + Math.round(40 * Math.abs(Math.sin(i))) };
  });
  return {
    totals: { all: 1698, open: 13, queued: 14, bot: 6, closed: 1665 },
    byDay,
    byStatus: [
      { name: "Encerrados", value: 1665 }, { name: "Em espera", value: 14 },
      { name: "Em andamento", value: 13 }, { name: "Na automação", value: 6 },
    ],
    byChannel: [
      { name: "CENTRAL MVFNET", value: 520 }, { name: "IBICUI - API Oficial", value: 410 },
      { name: "MVF NET CANAA 1730", value: 360 }, { name: "IGUAI - API Oficial", value: 280 }, { name: "Outros", value: 128 },
    ],
    byDepartment: [
      { name: "Suporte Técnico", value: 980 }, { name: "Financeiro", value: 430 }, { name: "Comercial", value: 288 },
    ],
  };
}

export async function getReportData(): Promise<ReportData> {
  if (PREVIEW_MODE) return mockReport();
  const sb = await createClient();

  // Contagens exatas no banco (antes vinham de uma lista cortada em 1.000 linhas).
  const contar = (status?: string) => {
    const q = sb.from("conversations").select("id", { count: "exact", head: true });
    return status ? q.eq("status", status) : q;
  };
  const [all, open, queued, bot, closed, { data: channels }, { data: depts }] = await Promise.all([
    contar(), contar("open"), contar("queued"), contar("bot"), contar("closed"),
    sb.from("channels").select("id, name"),
    sb.from("departments").select("id, name"),
  ]);
  const totals = { all: all.count ?? 0, open: open.count ?? 0, queued: queued.count ?? 0, bot: bot.count ?? 0, closed: closed.count ?? 0 };

  // Distribuições: conversas com movimento nos últimos 14 dias, por canal e setor.
  const desde = new Date(Date.now() - 14 * 86400000).toISOString();
  const rows = await todas<{ status: string; channel_id: string; department_id: string | null; last_message_at: string | null }>((de, ate) =>
    sb.from("conversations").select("status, channel_id, department_id, last_message_at").gte("last_message_at", desde).range(de, ate));
  const chName = new Map((channels ?? []).map((c: { id: string; name: string }) => [c.id, c.name]));
  const deptName = new Map((depts ?? []).map((d: { id: string; name: string }) => [d.id, d.name]));
  const byChannelMap: Record<string, number> = {};
  const byDeptMap: Record<string, number> = {};
  const byDayMap: Record<string, number> = {};
  const days: string[] = [];
  for (let i = 13; i >= 0; i--) {
    const key = dayKey(new Date(Date.now() - i * 86400000));
    days.push(key);
    byDayMap[key] = 0;
  }
  for (const r of rows) {
    const cn = chName.get(r.channel_id) ?? "Sem canal";
    byChannelMap[cn] = (byChannelMap[cn] ?? 0) + 1;
    if (r.department_id) {
      const dn = deptName.get(r.department_id) ?? "Outro";
      byDeptMap[dn] = (byDeptMap[dn] ?? 0) + 1;
    }
    if (r.last_message_at) {
      const key = dayKey(new Date(r.last_message_at));
      if (key in byDayMap) byDayMap[key]++;
    }
  }
  const topN = (m: Record<string, number>, n = 6) =>
    Object.entries(m).map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value).slice(0, n);

  return {
    totals,
    byDay: days.map((date) => ({ date, total: byDayMap[date] })),
    byStatus: (Object.keys(STATUS_LABEL) as (keyof typeof totals)[]).map((k) => ({ name: STATUS_LABEL[k], value: totals[k] })),
    byChannel: topN(byChannelMap),
    byDepartment: topN(byDeptMap),
  };
}

/** Relatório por atendente. */
export async function getAgentReports(): Promise<AgentReport[]> {
  if (PREVIEW_MODE) return [];
  const sb = await createClient();
  const [{ data: convs }, { data: profiles }] = await Promise.all([
    sb.from("conversations").select("assigned_user_id, status").not("assigned_user_id", "is", null).limit(5000),
    sb.from("profiles").select("id, name"),
  ]);
  const nameOf = new Map((profiles ?? []).map((p) => [p.id, p.name || p.id]));
  const map: Record<string, { total: number; open: number; closed: number }> = {};
  for (const c of convs ?? []) {
    const k = c.assigned_user_id as string;
    const e = (map[k] ??= { total: 0, open: 0, closed: 0 });
    e.total++;
    if (c.status === "open") e.open++;
    if (c.status === "closed") e.closed++;
  }
  return Object.entries(map)
    .map(([id, v]) => ({ name: nameOf.get(id) ?? id, ...v }))
    .sort((a, b) => b.total - a.total);
}

/** Relatório por cliente (top contatos). */
export async function getClientReports(): Promise<ClientReport[]> {
  if (PREVIEW_MODE) return [];
  const sb = await createClient();
  const { data } = await sb
    .from("conversations")
    .select("contact_id, contacts(name, phone), created_at")
    .order("created_at", { ascending: false })
    .limit(5000);
  const map: Record<string, { name: string; phone: string; total: number; last: string | null }> = {};
  for (const c of (data ?? []) as unknown as { contact_id: string; contacts: { name: string; phone: string } | null; created_at: string }[]) {
    const k = c.contact_id;
    if (!map[k]) map[k] = { name: c.contacts?.name ?? "—", phone: c.contacts?.phone ?? "", total: 0, last: null };
    map[k].total++;
    if (!map[k].last) map[k].last = c.created_at;
  }
  return Object.values(map).sort((a, b) => b.total - a.total).slice(0, 100);
}

/** Relatório CSAT. */
export async function getCsatReport(): Promise<CsatReport[]> {
  if (PREVIEW_MODE) return [];
  const sb = await createClient();
  const { data: convs } = await sb
    .from("conversations")
    .select("satisfaction, survey_id")
    .not("satisfaction", "is", null)
    .limit(5000);
  const { data: surveys } = await sb.from("satisfaction_surveys").select("id, name");
  const surveyName = new Map((surveys ?? []).map((s) => [s.id, s.name]));
  const map: Record<string, { sum: number; count: number; dist: Record<number, number> }> = {};
  for (const c of (convs ?? []) as { satisfaction: number; survey_id: string | null }[]) {
    const k = c.survey_id ?? "__default";
    const e = (map[k] ??= { sum: 0, count: 0, dist: {} });
    e.sum += c.satisfaction;
    e.count++;
    e.dist[c.satisfaction] = (e.dist[c.satisfaction] ?? 0) + 1;
  }
  return Object.entries(map).map(([id, v]) => ({
    survey: surveyName.get(id) ?? "Padrão",
    avg: v.count ? Math.round((v.sum / v.count) * 10) / 10 : 0,
    count: v.count,
    distribution: [1, 2, 3, 4, 5].map((n) => ({ note: n, count: v.dist[n] ?? 0 })),
  }));
}

/* ════════════════════════════════════════════════════════════════════════════
 * PAINEL DE KPIs — Essentiale Fragrance (Guia §1.3 — Indicadores de sucesso)
 * Cálculos a partir dos dados REAIS do banco (org Essentiale).
 * ════════════════════════════════════════════════════════════════════════════ */

export type PeriodDays = 7 | 30 | 90;

/**
 * Pacote de indicadores do painel de relatórios.
 *
 * "Atendimento" = cliente escreve depois de 3h ou mais sem conversa (ou pela primeira vez).
 * Um mesmo contato pode ter vários atendimentos no período. É a unidade usada para tempo de
 * resposta, taxa de resposta e quem atendeu (Ella ou equipe), porque a conversa é um fio só
 * por cliente e a data de criação dela não diz quando ele voltou.
 */
export interface KpiReport {
  periodDays: PeriodDays;
  volume: {
    /** Conversas com alguma mensagem no período. */
    conversations: number;
    atendimentos: number;
    contacts: number;
    msgsCliente: number;
    /** Conversas encerradas no período. */
    encerradas: number;
  };
  firstResponse: {
    medianSeconds: number | null;
    avgSeconds: number | null;
    sample: number;
    withinTargetPct: number | null;
    ellaMedianSeconds: number | null;
    ellaSample: number;
    equipeMedianSeconds: number | null;
    equipeSample: number;
  };
  responseRate: { atendimentos: number; answered: number; pct: number | null };
  ella: {
    /** Atendimentos em que a Ella respondeu. */
    atendeu: number;
    /** Atendimentos que a Ella conduziu sem mensagem da equipe. */
    soElla: number;
    /** Transferências da Ella para a equipe no período. */
    transferencias: number;
    pctTransferencia: number | null;
  };
  pedidos: {
    /** Pedidos registrados pela Ella no WhatsApp (sem cancelados e sem valor zero). */
    count: number;
    revenueCentavos: number;
    conversasComPedido: number;
    pct: number | null;
  };
  csat: { avg: number | null; count: number; distribution: { note: number; count: number }[] };
  disparos: {
    enviados: number;
    entregues: number;
    lidos: number;
    falhas: number;
    campanhas: { nome: string; enviados: number; entregues: number; lidos: number; falhas: number }[];
  };
  byDay: { date: string; atendimentos: number; ella: number; equipe: number; semResposta: number }[];
}

const TZ = "America/Recife";
const PAUSA_MS = 3 * 3_600_000;

/** Dia (dd/mm) no fuso de Recife. */
function dayKey(d: Date): string {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: TZ, day: "2-digit", month: "2-digit" }).format(d);
}

function quantile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  return sorted[base];
}

/** Busca todas as linhas, de 1.000 em 1.000 (o Supabase devolve no máximo 1.000 por consulta). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function todas<T>(montar: (de: number, ate: number) => any): Promise<T[]> {
  const out: T[] = [];
  for (let de = 0; de < 200_000; de += 1000) {
    const { data, error } = await montar(de, de + 999);
    if (error || !data?.length) break;
    out.push(...(data as T[]));
    if (data.length < 1000) break;
  }
  return out;
}

function mockKpiReport(periodDays: PeriodDays): KpiReport {
  const span = Math.min(periodDays, 30);
  const byDay = Array.from({ length: span }, (_, i) => {
    const d = new Date(Date.now() - (span - 1 - i) * 86400000);
    const at = 6 + Math.round(10 * Math.abs(Math.sin(i)));
    return { date: dayKey(d), atendimentos: at, ella: Math.round(at * 0.6), equipe: Math.round(at * 0.35), semResposta: 0 };
  });
  const at = byDay.reduce((s, d) => s + d.atendimentos, 0);
  return {
    periodDays,
    volume: { conversations: at, atendimentos: at, contacts: Math.round(at * 0.5), msgsCliente: at * 6, encerradas: Math.round(at * 0.7) },
    firstResponse: { medianSeconds: 18, avgSeconds: 95, sample: at, withinTargetPct: 80, ellaMedianSeconds: 12, ellaSample: Math.round(at * 0.6), equipeMedianSeconds: 600, equipeSample: Math.round(at * 0.35) },
    responseRate: { atendimentos: at, answered: at, pct: 100 },
    ella: { atendeu: Math.round(at * 0.6), soElla: Math.round(at * 0.2), transferencias: Math.round(at * 0.15), pctTransferencia: 25 },
    pedidos: { count: 0, revenueCentavos: 0, conversasComPedido: 0, pct: 0 },
    csat: { avg: null, count: 0, distribution: [1, 2, 3, 4, 5].map((note) => ({ note, count: 0 })) },
    disparos: { enviados: 0, entregues: 0, lidos: 0, falhas: 0, campanhas: [] },
    byDay,
  };
}

type MsgRow = { conversation_id: string; direction: string; sender_type: string; is_internal: boolean | null; body: string | null; created_at: string };

/** Calcula os indicadores do período (7/30/90 dias). */
export async function getKpiReport(periodDays: PeriodDays = 30): Promise<KpiReport> {
  if (PREVIEW_MODE) return mockKpiReport(periodDays);

  const sb = await createClient();
  const agora = Date.now();
  const inicio = agora - periodDays * 86400000;
  const sinceIso = new Date(inicio).toISOString();
  // 3h antes do início, para saber se a primeira mensagem do período abre atendimento novo.
  const desdeMsgs = new Date(inicio - PAUSA_MS).toISOString();

  const [msgs, contatosNovos, encerradas, pedidos, avaliacoes, envios] = await Promise.all([
    todas<MsgRow>((de, ate) =>
      sb.from("messages").select("conversation_id, direction, sender_type, is_internal, body, created_at")
        .gte("created_at", desdeMsgs).order("created_at", { ascending: true }).range(de, ate)),
    sb.from("contacts").select("id", { count: "exact", head: true }).gte("created_at", sinceIso),
    sb.from("conversations").select("id", { count: "exact", head: true }).eq("status", "closed").gte("closed_at", sinceIso),
    todas<{ conversation_id: string | null; total_centavos: number | null; status: string | null; created_at: string }>((de, ate) =>
      sb.from("orders").select("conversation_id, total_centavos, status, created_at").gte("created_at", sinceIso).range(de, ate)),
    todas<{ satisfaction: number }>((de, ate) =>
      sb.from("conversations").select("satisfaction").not("satisfaction", "is", null).gte("last_message_at", sinceIso).range(de, ate)),
    todas<{ campaign: string; status: string; sent_at: string | null; delivered_at: string | null; read_at: string | null; failed_at: string | null }>((de, ate) =>
      sb.from("disparo_envios").select("campaign, status, sent_at, delivered_at, read_at, failed_at")
        .or(`sent_at.gte.${sinceIso},failed_at.gte.${sinceIso}`).range(de, ate)),
  ]);

  // ── Atendimentos: percorre as mensagens de cada conversa em ordem. ─────────
  type At = { inicio: number; resposta: number | null; quem: "ella" | "equipe" | null; temElla: boolean; temEquipe: boolean };
  const porConversa = new Map<string, MsgRow[]>();
  for (const m of msgs) {
    if (m.is_internal) continue;
    (porConversa.get(m.conversation_id) ?? porConversa.set(m.conversation_id, []).get(m.conversation_id)!).push(m);
  }
  const atendimentos: At[] = [];
  const conversasAtivas = new Set<string>();
  let msgsCliente = 0;
  for (const [convId, lista] of porConversa) {
    let anterior = 0;
    let atual: At | null = null;
    for (const m of lista) {
      const t = new Date(m.created_at).getTime();
      if (t >= inicio && m.direction === "in") conversasAtivas.add(convId);
      if (m.direction === "in") {
        if (t >= inicio) msgsCliente++;
        if (t >= inicio && (!anterior || t - anterior >= PAUSA_MS)) {
          atual = { inicio: t, resposta: null, quem: null, temElla: false, temEquipe: false };
          atendimentos.push(atual);
        }
      } else if (atual && m.direction === "out") {
        const quem = m.sender_type === "bot" ? "ella" : m.sender_type === "agent" ? "equipe" : null;
        if (quem === "ella") atual.temElla = true;
        if (quem === "equipe") atual.temEquipe = true;
        if (quem && atual.resposta == null) { atual.resposta = t; atual.quem = quem; }
      }
      anterior = t;
    }
  }
  // Atendimento aberto há menos de 5 min ainda pode ser respondido: fica fora da taxa.
  const medidos = atendimentos.filter((a) => a.resposta != null || agora - a.inicio >= 5 * 60_000);
  const tempos = medidos.filter((a) => a.resposta != null).map((a) => (a.resposta! - a.inicio) / 1000);
  const temposElla = medidos.filter((a) => a.quem === "ella").map((a) => (a.resposta! - a.inicio) / 1000);
  const temposEquipe = medidos.filter((a) => a.quem === "equipe").map((a) => (a.resposta! - a.inicio) / 1000);
  const answered = tempos.length;

  const transferencias = msgs.filter((m) => m.sender_type === "system" && new Date(m.created_at).getTime() >= inicio && /transferido pela automa/i.test(m.body ?? "")).length;
  const atendeu = atendimentos.filter((a) => a.temElla).length;

  const pedidosValidos = pedidos.filter((o) => (o.total_centavos ?? 0) > 0 && !/cancel/i.test(o.status ?? ""));
  const convsComPedido = new Set(pedidosValidos.map((o) => o.conversation_id).filter(Boolean));

  const sats = avaliacoes.map((c) => c.satisfaction);
  const dist: Record<number, number> = {};
  for (const n of sats) dist[n] = (dist[n] ?? 0) + 1;

  const porCampanha = new Map<string, { nome: string; enviados: number; entregues: number; lidos: number; falhas: number }>();
  for (const e of envios) {
    const c = porCampanha.get(e.campaign) ?? { nome: e.campaign, enviados: 0, entregues: 0, lidos: 0, falhas: 0 };
    if (e.status === "failed") c.falhas++;
    else if (e.sent_at) c.enviados++;
    if (e.delivered_at) c.entregues++;
    if (e.read_at) c.lidos++;
    porCampanha.set(e.campaign, c);
  }
  const campanhas = [...porCampanha.values()];
  const soma = (k: "enviados" | "entregues" | "lidos" | "falhas") => campanhas.reduce((s, c) => s + c[k], 0);

  const span = Math.min(periodDays, 30);
  const dias: string[] = [];
  const porDia: Record<string, { atendimentos: number; ella: number; equipe: number; semResposta: number }> = {};
  for (let i = span - 1; i >= 0; i--) {
    const k = dayKey(new Date(agora - i * 86400000));
    dias.push(k);
    porDia[k] = { atendimentos: 0, ella: 0, equipe: 0, semResposta: 0 };
  }
  for (const a of medidos) {
    const d = porDia[dayKey(new Date(a.inicio))];
    if (!d) continue;
    d.atendimentos++;
    if (a.quem === "ella") d.ella++;
    else if (a.quem === "equipe") d.equipe++;
    else d.semResposta++;
  }

  const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : null);
  return {
    periodDays,
    volume: {
      conversations: conversasAtivas.size,
      atendimentos: atendimentos.length,
      contacts: contatosNovos.count ?? 0,
      msgsCliente,
      encerradas: encerradas.count ?? 0,
    },
    firstResponse: {
      medianSeconds: quantile(tempos, 0.5),
      avgSeconds: tempos.length ? tempos.reduce((s, v) => s + v, 0) / tempos.length : null,
      sample: tempos.length,
      withinTargetPct: pct(tempos.filter((t) => t < 60).length, tempos.length),
      ellaMedianSeconds: quantile(temposElla, 0.5),
      ellaSample: temposElla.length,
      equipeMedianSeconds: quantile(temposEquipe, 0.5),
      equipeSample: temposEquipe.length,
    },
    responseRate: { atendimentos: medidos.length, answered, pct: pct(answered, medidos.length) },
    ella: {
      atendeu,
      soElla: atendimentos.filter((a) => a.temElla && !a.temEquipe).length,
      transferencias,
      pctTransferencia: pct(transferencias, atendeu),
    },
    pedidos: {
      count: pedidosValidos.length,
      revenueCentavos: pedidosValidos.reduce((s, o) => s + (o.total_centavos ?? 0), 0),
      conversasComPedido: convsComPedido.size,
      pct: pct(convsComPedido.size, conversasAtivas.size),
    },
    csat: {
      avg: sats.length ? Math.round((sats.reduce((s, v) => s + v, 0) / sats.length) * 10) / 10 : null,
      count: sats.length,
      distribution: [1, 2, 3, 4, 5].map((n) => ({ note: n, count: dist[n] ?? 0 })),
    },
    disparos: { enviados: soma("enviados"), entregues: soma("entregues"), lidos: soma("lidos"), falhas: soma("falhas"), campanhas },
    byDay: dias.map((date) => ({ date, ...porDia[date] })),
  };
}
