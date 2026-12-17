import { createHmac, timingSafeEqual } from "node:crypto";
import { createServiceClient } from "@/lib/supabase/server";
import { getProvider } from "@/lib/whatsapp";
import type { Channel } from "@/lib/types";

// Integração com a Nuvemshop (app privado da loja).
// Uso atual: avisar a equipe no WhatsApp quando um pedido do site chega com OBSERVAÇÃO
// do cliente (ex.: "entregar até 14h"), que no painel é só um balãozinho fácil de perder.
//
// Config em integrations (type = "nuvemshop"):
//   { store_id, access_token, scope, alert_to: string[] }
// alert_to = números (ou id de grupo) que recebem o alerta, enviados pelo canal da loja.

const API = "https://api.nuvemshop.com.br/v1";
const UA = "Essentiale Atendimento (contato@benitechlab.com)";

export interface NsConfig {
  store_id: string;
  access_token: string;
  scope?: string;
  alert_to?: string[];
}

type DB = ReturnType<typeof createServiceClient>;

export async function getNsIntegration(db: DB, storeId?: string): Promise<{ id: string; organization_id: string; config: NsConfig } | null> {
  const { data } = await db.from("integrations").select("id, organization_id, config").eq("type", "nuvemshop").eq("active", true);
  const rows = (data ?? []) as { id: string; organization_id: string; config: NsConfig }[];
  return rows.find((r) => !storeId || String(r.config?.store_id) === String(storeId)) ?? null;
}

export async function nsFetch(cfg: NsConfig, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${API}/${cfg.store_id}${path}`, {
    ...init,
    headers: {
      Authentication: `bearer ${cfg.access_token}`,
      "User-Agent": UA,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
}

/** Confere a assinatura do webhook (HMAC-SHA256 do corpo cru com o client secret do app). */
export function verifyNsHmac(rawBody: string, header: string | null): boolean {
  const secret = process.env.NUVEMSHOP_CLIENT_SECRET;
  if (!secret || !header) return false;
  const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(digest);
  const b = Buffer.from(header.trim());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Troca o código da autorização pelo token permanente da loja. */
export async function exchangeNsCode(code: string): Promise<{ access_token: string; user_id: string; scope: string }> {
  const r = await fetch("https://www.nuvemshop.com.br/apps/authorize/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: process.env.NUVEMSHOP_CLIENT_ID,
      client_secret: process.env.NUVEMSHOP_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
    }),
  });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; user_id?: string | number; scope?: string; error_description?: string; error?: string };
  if (!r.ok || !j.access_token || !j.user_id) throw new Error(j.error_description ?? j.error ?? `token HTTP ${r.status}`);
  return { access_token: j.access_token, user_id: String(j.user_id), scope: j.scope ?? "" };
}

/** Garante os webhooks de pedido apontando para o nosso endpoint. */
export async function ensureNsWebhooks(cfg: NsConfig, baseUrl: string): Promise<string[]> {
  const url = `${baseUrl}/api/webhooks/nuvemshop`;
  const feitos: string[] = [];
  const atual = await nsFetch(cfg, "/webhooks").then((r) => (r.ok ? r.json() : [])).catch(() => []);
  const existentes = new Set((Array.isArray(atual) ? atual : []).filter((w) => w?.url === url).map((w) => String(w.event)));
  for (const event of ["order/created", "order/paid"]) {
    if (existentes.has(event)) { feitos.push(`${event} (já existia)`); continue; }
    const r = await nsFetch(cfg, "/webhooks", { method: "POST", body: JSON.stringify({ event, url }) });
    feitos.push(`${event}: HTTP ${r.status}`);
  }
  return feitos;
}

interface NsOrder {
  id: number;
  number?: number;
  note?: string | null;
  contact_name?: string | null;
  contact_phone?: string | null;
  payment_status?: string | null;
  shipping_option?: string | null;
  shipping_address?: { locality?: string | null; city?: string | null } | null;
  products?: { name?: string; quantity?: number | string }[];
}

const PAGAMENTO: Record<string, string> = { paid: "pago", pending: "aguardando pagamento", authorized: "autorizado" };

export function formatNsAlert(o: NsOrder): string {
  const itens = (o.products ?? []).slice(0, 6).map((p) => `${p.quantity ?? 1}x ${p.name ?? "item"}`).join(", ");
  const bairro = o.shipping_address?.locality || o.shipping_address?.city || "";
  const linhas = [
    `*Pedido #${o.number ?? o.id} do site tem OBSERVAÇÃO do cliente*`,
    "",
    `"${(o.note ?? "").trim()}"`,
    "",
    `Cliente: ${o.contact_name ?? "-"}${o.contact_phone ? ` (${o.contact_phone})` : ""}`,
    itens ? `Itens: ${itens}` : "",
    o.shipping_option ? `Envio: ${o.shipping_option}${bairro ? ` - ${bairro}` : ""}` : "",
    `Pagamento: ${PAGAMENTO[o.payment_status ?? ""] ?? o.payment_status ?? "-"}`,
  ];
  return linhas.filter((l, i) => l !== "" || i === 1 || i === 3).join("\n");
}

/**
 * Processa um aviso de pedido: busca o pedido e, se houver observação do cliente,
 * avisa a equipe (uma vez por pedido). Sempre registra em app_logs.
 */
export async function handleNsOrderEvent(storeId: string, event: string, orderId: number | string): Promise<void> {
  const db = createServiceClient();
  const integ = await getNsIntegration(db, storeId);
  if (!integ) return;
  const org = integ.organization_id;
  const log = (level: string, message: string, meta: Record<string, unknown>) =>
    db.from("app_logs").insert({ level, source: "nuvemshop", organization_id: org, message, meta: { event, order_id: String(orderId), ...meta } });

  const r = await nsFetch(integ.config, `/orders/${orderId}`);
  if (!r.ok) { await log("error", `Falha ao buscar pedido ${orderId}: HTTP ${r.status}`, {}); return; }
  const order = (await r.json()) as NsOrder;
  const nota = (order.note ?? "").trim();
  if (!nota) { await log("info", `Pedido #${order.number ?? orderId} sem observação`, { number: order.number ?? null }); return; }

  // Uma vez por pedido (a Nuvemshop pode reenviar e manda created + paid).
  const { data: ja } = await db.from("app_logs").select("id").eq("source", "nuvemshop").eq("meta->>order_id", String(orderId)).eq("meta->>alerta", "enviado").limit(1);
  if (ja?.length) return;

  const destinos = (integ.config.alert_to ?? []).filter(Boolean);
  const texto = formatNsAlert(order);
  if (!destinos.length) {
    await log("warn", `Pedido #${order.number ?? orderId} com observação, mas sem destino de alerta configurado: ${nota.slice(0, 300)}`, { number: order.number ?? null, alerta: "sem_destino" });
    return;
  }
  const { data: channel } = await db.from("channels").select("*").eq("organization_id", org).eq("status", "connected").limit(1).maybeSingle();
  if (!channel) { await log("error", `Pedido #${order.number ?? orderId} com observação, mas nenhum canal conectado`, { alerta: "sem_canal" }); return; }
  const prov = getProvider(channel as Channel);
  const falhas: string[] = [];
  for (const to of destinos) {
    await prov.sendText({ to, text: texto }).catch((e: Error) => { falhas.push(`${to}: ${e?.message ?? e}`); });
  }
  await log(falhas.length === destinos.length ? "error" : "info", `Pedido #${order.number ?? orderId} com observação: ${nota.slice(0, 300)}`, {
    number: order.number ?? null, alerta: falhas.length === destinos.length ? "falhou" : "enviado", destinos, falhas,
  });
}
