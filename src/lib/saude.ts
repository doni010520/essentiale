import "server-only";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { format } from "node:util";
import { createServiceClient } from "@/lib/supabase/server";
import { avaliarAmostra, criarFiltroRepeticao, type AmostraSaude } from "@/lib/saude-regras";

// =====================================================================
// Monitor de saúde do servidor (trazido do MVF)
//
// Por quê: em 15/10/2026 o sistema travou ~2 min duas vezes (15:52 e 19:06)
// e não havia como saber se foi o processo Node ou o banco — os logs do
// container só existem no Easypanel. Tudo aqui grava em app_logs (source
// "saude" e "console"), visível pelo /superadmin e pela REST.
//
// - A cada 30s: atraso do próprio tick (servidor congelado), atraso máximo
//   do event loop e tempo de um SELECT trivial no banco.
// - Resumo "pulso" a cada 5 min (info); alerta NA HORA quando passa do limite.
// - Banco fora → o alerta fica na memória e é gravado quando ele voltar.
// - console.error passa a ir também para app_logs (com anti-enxurrada).
// =====================================================================

const INTERVALO_MS = 30_000;
const RESUMO_A_CADA = 10; // 10 × 30s = 5 min
const TIMEOUT_BANCO_MS = 15_000;
const MAX_PENDENTES = 50;

type Linha = { level: string; source: string; message: string; meta: Record<string, unknown> | null; created_at?: string };
const pendentes: Linha[] = [];

async function gravar(linhas: Linha[]): Promise<boolean> {
  try {
    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) return true;
    const { error } = await createServiceClient()
      .from("app_logs")
      .insert(linhas)
      .abortSignal(AbortSignal.timeout(TIMEOUT_BANCO_MS));
    return !error;
  } catch {
    return false;
  }
}

/** Grava; se falhar (banco fora), guarda para a próxima tentativa. */
async function gravarOuGuardar(l: Linha) {
  const lote = [...pendentes.splice(0), { ...l, created_at: l.created_at ?? new Date().toISOString() }];
  if (!(await gravar(lote))) pendentes.push(...lote.slice(-MAX_PENDENTES));
}

async function medirBanco(): Promise<{ ms: number | null; erro: string | null }> {
  const t0 = performance.now();
  try {
    const { error } = await createServiceClient()
      .from("organizations")
      .select("id")
      .limit(1)
      .abortSignal(AbortSignal.timeout(TIMEOUT_BANCO_MS));
    if (error) return { ms: null, erro: error.message.slice(0, 120) };
    return { ms: Math.round(performance.now() - t0), erro: null };
  } catch (e) {
    const msg = (e as Error)?.name === "TimeoutError" || /abort/i.test(String(e)) ? `sem resposta em ${TIMEOUT_BANCO_MS / 1000}s` : String((e as Error)?.message ?? e).slice(0, 120);
    return { ms: null, erro: msg };
  }
}

export function iniciarMonitorSaude() {
  const h = monitorEventLoopDelay({ resolution: 20 });
  h.enable();
  let ultimo = performance.now();
  let n = 0;
  let pior: AmostraSaude | null = null;

  const tick = async () => {
    const agora = performance.now();
    const pausaMs = Math.max(0, Math.round(agora - ultimo - INTERVALO_MS));
    ultimo = agora;
    const lagMaxMs = Math.round(h.max / 1e6);
    const lagP99Ms = Math.round(h.percentile(99) / 1e6);
    h.reset();
    const banco = await medirBanco();
    const mem = process.memoryUsage();
    const a: AmostraSaude = {
      pausaMs, lagMaxMs, lagP99Ms,
      bancoMs: banco.ms, bancoErro: banco.erro,
      rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576),
    };
    if (!pior || pausaMs + lagMaxMs + (a.bancoMs ?? 99_999) > pior.pausaMs + pior.lagMaxMs + (pior.bancoMs ?? 99_999)) pior = a;

    const { nivel, motivos } = avaliarAmostra(a);
    if (nivel !== "info") {
      await gravarOuGuardar({ level: nivel, source: "saude", message: motivos.join(" · "), meta: a });
    } else if (pendentes.length) {
      await gravarOuGuardar({ level: "info", source: "saude", message: "banco voltou a responder", meta: a });
    }
    if (++n % RESUMO_A_CADA === 0 && pior) {
      const p = pior;
      pior = null;
      await gravarOuGuardar({
        level: "info", source: "saude",
        message: `pulso 5min: pior atraso ${p.lagMaxMs}ms, banco ${p.bancoMs ?? "falhou"}ms, ${p.rssMb}MB`,
        meta: p,
      });
    }
  };

  setInterval(() => void tick().catch(() => {}), INTERVALO_MS);
}

/** console.error continua no console E vai para app_logs (source "console"). */
export function capturarConsoleError() {
  const original = console.error.bind(console);
  const filtro = criarFiltroRepeticao();
  let dentro = false;
  console.error = (...args: unknown[]) => {
    original(...args);
    if (dentro) return; // nunca recursivo
    try {
      dentro = true;
      const texto = format(...args).slice(0, 2000);
      const { gravar: deveGravar, repeticoesAnteriores } = filtro(texto.slice(0, 200), Date.now());
      if (!deveGravar) return;
      void gravarOuGuardar({
        level: "error", source: "console", message: texto,
        meta: repeticoesAnteriores ? { repeticoesAnteriores } : null,
      });
    } catch {
      /* captura nunca derruba quem logou */
    } finally {
      dentro = false;
    }
  };
}
