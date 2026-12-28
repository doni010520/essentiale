// Tarefas periódicas dentro do próprio servidor Next (processo Node único no EasyPanel):
// monitor de saúde, console.error gravado em app_logs e o vigia (canal caído, cliente
// esperando na fila, varredura de mensagens que o webhook perdeu). `register()` roda uma
// vez quando o servidor sobe.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // Tempo para abrir cada conexão: o padrão do Node (250ms por endereço) derrubava envios
  // quando a latência oscilava (MVF 29/10). Com 3s os envios saem normalmente.
  const net = await import("node:net");
  net.setDefaultAutoSelectFamilyAttemptTimeout?.(3000);

  const g = globalThis as unknown as { __essVigia?: boolean };
  if (g.__essVigia) return;
  g.__essVigia = true;

  try {
    const { iniciarMonitorSaude, capturarConsoleError } = await import("@/lib/saude");
    capturarConsoleError();
    iniciarMonitorSaude();
  } catch (e) {
    console.warn("[saude]", (e as Error)?.message);
  }

  if (process.env.VIGIA_DESLIGADO === "1") return;
  const { rodarVigia } = await import("@/lib/vigia");
  const tick = () => rodarVigia().catch((e) => console.warn("[vigia]", (e as Error)?.message));
  const INTERVALO_MS = Number(process.env.VIGIA_INTERVALO_MS ?? 180_000); // 3 min
  setTimeout(() => {
    void tick();
    setInterval(() => void tick(), INTERVALO_MS);
  }, 30_000);
}
