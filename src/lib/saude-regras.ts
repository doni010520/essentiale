// Regras puras do monitor de saúde (sem I/O) — separadas para teste.
// Ver src/lib/saude.ts.

export type AmostraSaude = {
  /** Quanto o tick atrasou além do intervalo esperado (servidor congelado). */
  pausaMs: number;
  /** Maior atraso do event loop na janela (monitorEventLoopDelay). */
  lagMaxMs: number;
  lagP99Ms: number;
  /** Tempo de um SELECT trivial no banco; null quando falhou. */
  bancoMs: number | null;
  bancoErro: string | null;
  rssMb: number;
  heapMb: number;
};

export const LIMITES = {
  pausaMs: 5_000,
  lagMs: 1_000,
  bancoMs: 2_000,
};

const seg = (ms: number) => `${(ms / 1000).toFixed(1).replace(".", ",")}s`;

/** Classifica uma amostra: info (normal), warn (lento) ou error (parado/fora). */
export function avaliarAmostra(a: AmostraSaude): { nivel: "info" | "warn" | "error"; motivos: string[] } {
  const motivos: string[] = [];
  let grave = false;
  if (a.pausaMs >= LIMITES.pausaMs) {
    motivos.push(`servidor ficou parado ${seg(a.pausaMs)}`);
    grave = true;
  } else if (a.lagMaxMs >= LIMITES.lagMs) {
    motivos.push(`servidor engasgou ${seg(a.lagMaxMs)}`);
  }
  if (a.bancoErro) {
    motivos.push(`banco não respondeu (${a.bancoErro})`);
    grave = true;
  } else if (a.bancoMs != null && a.bancoMs >= LIMITES.bancoMs) {
    motivos.push(`banco lento ${seg(a.bancoMs)}`);
  }
  return { nivel: grave ? "error" : motivos.length ? "warn" : "info", motivos };
}

/**
 * Anti-enxurrada do console.error → app_logs: a mesma mensagem só é gravada
 * uma vez por janela (as repetições viram contagem) e há um teto por minuto.
 */
export function criarFiltroRepeticao(janelaMs = 60_000, tetoPorMinuto = 20) {
  const vistos = new Map<string, { desde: number; repeticoes: number }>();
  let minuto = 0;
  let noMinuto = 0;
  return (chave: string, agora: number): { gravar: boolean; repeticoesAnteriores: number } => {
    const m = Math.floor(agora / 60_000);
    if (m !== minuto) { minuto = m; noMinuto = 0; }
    const v = vistos.get(chave);
    if (v && agora - v.desde < janelaMs) {
      v.repeticoes++;
      return { gravar: false, repeticoesAnteriores: 0 };
    }
    if (noMinuto >= tetoPorMinuto) return { gravar: false, repeticoesAnteriores: 0 };
    noMinuto++;
    const anteriores = v?.repeticoes ?? 0;
    vistos.set(chave, { desde: agora, repeticoes: 0 });
    if (vistos.size > 500) {
      for (const [k, x] of vistos) if (agora - x.desde >= janelaMs) vistos.delete(k);
    }
    return { gravar: true, repeticoesAnteriores: anteriores };
  };
}
