"use client";

import { useRouter, useSearchParams } from "next/navigation";
import {
  ResponsiveContainer, Bar, XAxis, YAxis, CartesianGrid, Tooltip, BarChart,
} from "recharts";
import {
  Clock, MessageSquareReply, ShoppingBag, UserCheck, Star, Send,
} from "lucide-react";
import { Card } from "@/components/ui";
import { cn } from "@/lib/utils";
import type { KpiReport, PeriodDays } from "@/lib/data/reports";

const BRAND = "#7d9b6a"; // --color-brand (recharts SVG não lê var() de forma confiável)
const BRAND_SOFT = "#cdd9c2"; // tom claro do verde para barras secundárias
const INK_SOFT = "#7a8699";
const GRID = "#eef0f3";

const PERIODS: { value: PeriodDays; label: string }[] = [
  { value: 7, label: "7 dias" },
  { value: 30, label: "30 dias" },
  { value: 90, label: "90 dias" },
];

function brl(centavos: number) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(centavos / 100);
}

function fmtDuration(seconds: number | null): string {
  if (seconds == null) return "—";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return s ? `${m}min ${s}s` : `${m}min`;
}

export function RelatoriosClient({ report }: { report: KpiReport }) {
  const router = useRouter();
  const searchParams = useSearchParams();

  function setPeriod(p: PeriodDays) {
    const params = new URLSearchParams(searchParams.toString());
    params.set("periodo", String(p));
    router.push(`?${params.toString()}`);
  }

  const { volume, firstResponse, responseRate, ella, pedidos, csat, disparos } = report;
  const taxa = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");

  return (
    <div className="space-y-5 pb-4">
      {/* Filtro de período */}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <p className="text-sm text-ink-soft">
          Últimos {report.periodDays} dias · atendimento = cliente escreve depois de 3h ou mais sem conversa
        </p>
        <div className="flex w-full gap-1 rounded-lg bg-gray-100 p-0.5 text-sm sm:w-auto">
          {PERIODS.map((p) => (
            <button
              key={p.value}
              onClick={() => setPeriod(p.value)}
              className={cn(
                "flex-1 rounded-md px-3 py-1.5 font-medium transition sm:flex-none",
                report.periodDays === p.value ? "bg-surface text-ink shadow-sm" : "text-ink-soft hover:text-ink",
              )}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {/* Resumo de volume */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <VolumeCard label="Atendimentos" value={volume.atendimentos.toLocaleString("pt-BR")} />
        <VolumeCard label="Clientes que conversaram" value={volume.conversations.toLocaleString("pt-BR")} />
        <VolumeCard label="Contatos novos" value={volume.contacts.toLocaleString("pt-BR")} />
        <VolumeCard label="Mensagens de clientes" value={volume.msgsCliente.toLocaleString("pt-BR")} />
        <VolumeCard label="Encerradas" value={volume.encerradas.toLocaleString("pt-BR")} />
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {/* 1) Tempo de 1ª resposta */}
        <KpiCard
          icon={<Clock size={18} />}
          title="Tempo de 1ª resposta"
          meta="meta < 1 min"
          metaOk={firstResponse.medianSeconds != null && firstResponse.medianSeconds < 60}
        >
          {firstResponse.sample === 0 ? (
            <NoData />
          ) : (
            <>
              <Big value={fmtDuration(firstResponse.medianSeconds)} suffix="mediana" />
              <ul className="mt-2 space-y-0.5 text-xs text-ink-soft">
                <li>Quando a Ella responde: <span className="font-medium text-ink">{fmtDuration(firstResponse.ellaMedianSeconds)}</span> ({firstResponse.ellaSample})</li>
                <li>Quando a equipe responde: <span className="font-medium text-ink">{fmtDuration(firstResponse.equipeMedianSeconds)}</span> ({firstResponse.equipeSample})</li>
                <li>Respondidos em até 1 min: <span className="font-medium text-ink">{firstResponse.withinTargetPct ?? 0}%</span></li>
              </ul>
            </>
          )}
        </KpiCard>

        {/* 2) Taxa de resposta */}
        <KpiCard
          icon={<MessageSquareReply size={18} />}
          title="Atendimentos respondidos"
          meta="meta 100%"
          metaOk={responseRate.pct === 100}
        >
          {responseRate.atendimentos === 0 ? (
            <NoData />
          ) : (
            <>
              <Big value={`${responseRate.pct ?? 0}%`} suffix="respondidos" />
              <ProgressBar pct={responseRate.pct ?? 0} />
              <p className="mt-2 text-xs text-ink-soft">
                {responseRate.answered} de {responseRate.atendimentos} atendimentos tiveram resposta
              </p>
            </>
          )}
        </KpiCard>

        {/* 3) Ella */}
        <KpiCard icon={<UserCheck size={18} />} title="Ella (IA)" meta="atendimento automático">
          {ella.atendeu === 0 ? (
            <NoData label="A Ella não atendeu no período" />
          ) : (
            <>
              <Big value={ella.atendeu.toLocaleString("pt-BR")} suffix="atendimentos com a Ella" />
              <ul className="mt-2 space-y-0.5 text-xs text-ink-soft">
                <li>Conduzidos só pela Ella: <span className="font-medium text-ink">{ella.soElla}</span></li>
                <li>Passados para a equipe: <span className="font-medium text-ink">{ella.transferencias}</span> ({ella.pctTransferencia ?? 0}%)</li>
              </ul>
            </>
          )}
        </KpiCard>

        {/* 4) Disparos */}
        <KpiCard icon={<Send size={18} />} title="Disparos" meta="API oficial">
          {disparos.enviados + disparos.falhas === 0 ? (
            <NoData label="Nenhum disparo no período" />
          ) : (
            <>
              <Big value={disparos.entregues.toLocaleString("pt-BR")} suffix="entregues" />
              <ul className="mt-2 space-y-0.5 text-xs text-ink-soft">
                <li>Lidos: <span className="font-medium text-ink">{disparos.lidos}</span> ({taxa(disparos.lidos, disparos.entregues)} dos entregues)</li>
                <li>Falhas: <span className="font-medium text-ink">{disparos.falhas}</span></li>
                {disparos.campanhas.map((c) => (
                  <li key={c.nome}>{c.nome}: {c.entregues} entregues, {c.lidos} lidos</li>
                ))}
              </ul>
            </>
          )}
        </KpiCard>

        {/* 5) Pedidos registrados pela Ella */}
        <KpiCard icon={<ShoppingBag size={18} />} title="Pedidos pelo WhatsApp" meta="registrados pela Ella">
          <Big value={pedidos.count.toLocaleString("pt-BR")} suffix={pedidos.count ? brl(pedidos.revenueCentavos) : "pedidos"} />
          <p className="mt-2 text-xs text-ink-soft">
            Conta só os pedidos que a Ella registrou. As vendas do site e as fechadas pela equipe ficam na Nuvemshop, que ainda não está ligada ao sistema.
          </p>
        </KpiCard>

        {/* 6) CSAT */}
        <KpiCard
          icon={<Star size={18} />}
          title="Satisfação"
          meta="meta ≥ 4,7"
          metaOk={csat.avg != null && csat.avg >= 4.7}
        >
          {csat.count === 0 ? (
            <NoData label="Sem avaliações ainda" />
          ) : (
            <>
              <div className="flex items-baseline gap-1">
                <Star size={20} className="fill-yellow-400 text-yellow-400" />
                <span className="tnum text-3xl font-bold text-ink">{csat.avg?.toFixed(1)}</span>
                <span className="text-xs text-ink-soft">({csat.count} avaliações)</span>
              </div>
              <div className="mt-3 flex items-end gap-2">
                {csat.distribution.map((d) => {
                  const max = Math.max(1, ...csat.distribution.map((x) => x.count));
                  return (
                    <div key={d.note} className="flex-1 text-center">
                      <div className="mx-auto mb-1 flex h-16 w-full max-w-[34px] items-end overflow-hidden rounded-t bg-gray-100">
                        <div className="w-full rounded-t bg-brand transition-all" style={{ height: `${(d.count / max) * 100}%` }} />
                      </div>
                      <p className="text-[11px] font-medium text-ink">{d.note}★</p>
                      <p className="text-[10px] text-ink-soft">{d.count}</p>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </KpiCard>
      </div>

      {/* Série diária: quem respondeu cada atendimento */}
      <Card>
        <h3 className="mb-3 text-sm font-semibold text-ink">Atendimentos por dia</h3>
        <div className="w-full min-w-0">
          <ResponsiveContainer width="100%" height={280}>
            <BarChart data={report.byDay}>
              <CartesianGrid strokeDasharray="3 3" stroke={GRID} vertical={false} />
              <XAxis dataKey="date" tick={{ fontSize: 11, fill: INK_SOFT }} />
              <YAxis tick={{ fontSize: 11, fill: INK_SOFT }} allowDecimals={false} />
              <Tooltip />
              <Bar dataKey="ella" name="Ella respondeu" stackId="a" fill={BRAND} />
              <Bar dataKey="equipe" name="Equipe respondeu" stackId="a" fill={BRAND_SOFT} />
              <Bar dataKey="semResposta" name="Sem resposta" stackId="a" fill="#f59e0b" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </Card>
    </div>
  );
}

/* ── Subcomponentes ──────────────────────────────────────────────────────── */

function VolumeCard({ label, value, accent = "text-ink" }: { label: string; value: string; accent?: string }) {
  return (
    <Card className="py-4">
      <p className="text-xs text-ink-soft">{label}</p>
      <p className={cn("tnum mt-1 text-2xl font-bold leading-tight", accent)}>{value}</p>
    </Card>
  );
}

function KpiCard({
  icon, title, meta, metaOk, children,
}: {
  icon: React.ReactNode;
  title: string;
  meta: string;
  metaOk?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Card>
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-light text-brand">{icon}</span>
          <h3 className="text-sm font-semibold text-ink">{title}</h3>
        </div>
        <span
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
            metaOk === true ? "bg-success-bg text-green-700"
              : metaOk === false ? "bg-amber-100 text-amber-700"
              : "bg-gray-100 text-ink-soft",
          )}
        >
          {meta}
        </span>
      </div>
      {children}
    </Card>
  );
}

function Big({ value, suffix }: { value: string; suffix?: string }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="tnum text-3xl font-bold text-ink">{value}</span>
      {suffix && <span className="text-xs text-ink-soft">{suffix}</span>}
    </div>
  );
}

function ProgressBar({ pct }: { pct: number }) {
  return (
    <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-gray-100">
      <div className="h-full rounded-full bg-brand transition-all" style={{ width: `${Math.min(100, pct)}%` }} />
    </div>
  );
}

function NoData({ label = "Sem dados ainda" }: { label?: string }) {
  return (
    <div className="py-4">
      <p className="text-sm text-ink-soft">{label}</p>
    </div>
  );
}
