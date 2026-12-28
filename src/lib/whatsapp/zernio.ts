import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Channel } from "@/lib/types";
import { createServiceClient } from "@/lib/supabase/server";
import type {
  ChannelProvider,
  ConnectResult,
  InboundMessage,
  SendButtonsParams,
  SendMediaParams,
  SendTextParams,
} from "./types";

// Provedor Zernio: API Oficial do WhatsApp em COEXISTÊNCIA (o número continua no app
// WhatsApp Business do celular e também responde pela API).
// Credenciais do canal: { api_key, account_id, webhook_secret }. external_id = account_id.
// Envio: POST /inbox/conversations cria ou reusa a conversa com o número (texto livre
// dentro da janela de 24h, ou modelo aprovado fora dela).

const BASE = "https://zernio.com/api/v1";

interface ZernioCreds {
  api_key?: string;
  account_id?: string;
  webhook_secret?: string;
}

const ATTACH: Record<SendMediaParams["kind"], string> = {
  image: "image", audio: "audio", video: "video", document: "file", sticker: "image",
};

export class ZernioProvider implements ChannelProvider {
  private apiKey: string;
  private accountId: string;

  constructor(channel: Channel) {
    const c = (channel.credentials ?? {}) as ZernioCreds;
    this.apiKey = c.api_key ?? "";
    this.accountId = c.account_id ?? channel.external_id ?? "";
  }

  private async req(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    // A mesma chave de idempotência vale para as duas tentativas: a Zernio descarta a repetida,
    // então repetir depois de queda de rede, tempo esgotado ou 5xx não manda nada em dobro.
    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      ...(init.method && init.method !== "GET" ? { "Idempotency-Key": randomUUID() } : {}),
      ...(init.headers as Record<string, string>),
    };
    let ultimoErro: unknown;
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      if (tentativa) await new Promise((r) => setTimeout(r, 2000));
      let res: Response;
      try {
        res = await fetch(`${BASE}${path}`, { ...init, headers, signal: AbortSignal.timeout(40_000) });
      } catch (e) {
        ultimoErro = e;
        continue;
      }
      const text = await res.text();
      if (res.status >= 500 && tentativa === 0) {
        ultimoErro = new Error(`Zernio ${init.method ?? "GET"} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
        continue;
      }
      if (!res.ok) throw new Error(`Zernio ${init.method ?? "GET"} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    }
    const e = ultimoErro as { name?: string; message?: string; cause?: { code?: string } } | undefined;
    if (e instanceof Error && /^Zernio /.test(e.message)) throw e;
    throw new Error(`Zernio ${init.method ?? "GET"} ${path} -> ${e?.name === "TimeoutError" ? "sem resposta em 40s" : `falha de rede${e?.cause?.code ? ` (${e.cause.code})` : ""}`} após nova tentativa`);
  }

  /** Conversas com movimento desde `desde` (ISO), para a varredura. */
  async recentConversations(desde: string): Promise<{ id: string; participantId?: string; participantName?: string }[]> {
    const r = await this.req(`/inbox/conversations?accountId=${encodeURIComponent(this.accountId)}&platform=whatsapp&updatedSince=${encodeURIComponent(desde)}&limit=50&sortOrder=desc`);
    return ((r.data ?? r.conversations ?? []) as { id: string; participantId?: string; participantName?: string }[]);
  }

  /** Últimas mensagens de uma conversa da Zernio. */
  async conversationMessages(conversationId: string, limit = 20): Promise<Record<string, unknown>[]> {
    const r = await this.req(`/inbox/conversations/${encodeURIComponent(conversationId)}/messages?accountId=${encodeURIComponent(this.accountId)}&limit=${limit}&sortOrder=desc`);
    return ((r.messages ?? r.data ?? []) as Record<string, unknown>[]);
  }

  /** Id da conversa da Zernio com esse número (gravado a cada evento recebido). */
  private async conversationId(phone: string): Promise<string | null> {
    const { data } = await createServiceClient()
      .from("zernio_conversations").select("conversation_id")
      .eq("account_id", this.accountId).eq("phone", phone).maybeSingle();
    return (data?.conversation_id as string | undefined) ?? null;
  }

  /**
   * Resposta livre: vai na conversa já existente (janela de 24h).
   * Modelo (`templateName`) ou número sem conversa: abre a conversa pelo número.
   */
  private async send(to: string, body: Record<string, unknown>): Promise<{ externalId?: string }> {
    const phone = to.replace(/\D/g, "");
    const conv = body.templateName ? null : await this.conversationId(phone);
    const r = conv
      ? await this.req(`/inbox/conversations/${encodeURIComponent(conv)}/messages`, {
          method: "POST",
          body: JSON.stringify({ accountId: this.accountId, ...body }),
        })
      : await this.req("/inbox/conversations", {
          method: "POST",
          body: JSON.stringify({ accountId: this.accountId, participantId: `+${phone}`, ...body }),
        });
    const d = (r.data ?? r) as { messageId?: string; platformMessageId?: string; conversationId?: string };
    if (!conv && d.conversationId) {
      await createServiceClient().from("zernio_conversations")
        .upsert({ account_id: this.accountId, phone, conversation_id: d.conversationId, updated_at: new Date().toISOString() });
    }
    return { externalId: d.platformMessageId ?? d.messageId };
  }

  async connect(): Promise<ConnectResult> {
    return { status: await this.status(), externalId: this.accountId };
  }

  async status(): Promise<Channel["status"]> {
    try {
      const r = await this.req("/accounts");
      const acc = ((r.accounts ?? []) as { _id?: string; isActive?: boolean; metadata?: { metaStatus?: string } }[]).find((a) => a._id === this.accountId);
      if (!acc) return "disconnected";
      return acc.isActive !== false ? "connected" : "disconnected";
    } catch {
      return "error";
    }
  }

  async sendText({ to, text }: SendTextParams) {
    return this.send(to, { message: text });
  }

  async sendMedia({ to, url, caption, kind }: SendMediaParams) {
    return this.send(to, { attachmentUrl: url, attachmentType: ATTACH[kind] ?? "file", ...(caption ? { message: caption } : {}) });
  }

  /** Card com imagem (opcional) + até 3 botões de resposta. O clique volta com o `payload`. */
  async sendButtons({ to, body, imageUrl, buttons }: SendButtonsParams) {
    return this.send(to, {
      message: body,
      buttons: buttons.slice(0, 3).map((b) => ({ title: b.title.slice(0, 20), payload: b.id.slice(0, 256) })),
      ...(imageUrl ? { attachmentUrl: imageUrl, attachmentType: "image" } : {}),
    });
  }

  /** Modelo aprovado pela Meta (disparo / fora da janela de 24h). `components` = valores das variáveis, em ordem. */
  async sendTemplate({ to, name, language, components }: { to: string; name: string; language: string; components?: unknown[] }) {
    return this.send(to, {
      templateName: name,
      templateLanguage: language,
      ...(components?.length ? { templateParams: components.map((c) => String(c)) } : {}),
    });
  }

  /** Modelos de mensagem da conta com o status na Meta (PENDING, APPROVED, REJECTED...). */
  async listTemplates(): Promise<{ name: string; status: string; language: string }[]> {
    const r = await this.req(`/whatsapp/templates?accountId=${encodeURIComponent(this.accountId)}`);
    const t = (r.templates ?? (r.data as Record<string, unknown> | undefined)?.templates ?? []) as Record<string, unknown>[];
    return t.map((x) => ({ name: String(x.name ?? ""), status: String(x.status ?? "").toUpperCase(), language: String(x.language ?? "") }));
  }

  /** A mídia do WhatsApp vem por URL autenticada da Zernio (e expira): mandar o token ao baixar. */
  mediaHeaders(url: string): Record<string, string> {
    try {
      return new URL(url).hostname.endsWith("zernio.com") ? { Authorization: `Bearer ${this.apiKey}` } : {};
    } catch {
      return {};
    }
  }
}

/** Confere X-Zernio-Signature (HMAC-SHA256 do corpo cru, em hex). */
export function verifyZernioSignature(rawBody: string, header: string | null, secret: string | undefined): boolean {
  if (!secret || !header) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"));
  const got = Buffer.from(header.trim());
  return expected.length === got.length && timingSafeEqual(expected, got);
}

interface ZAttachment { type?: string; url?: string; name?: string; mimeType?: string }
interface ZEvent {
  id?: string;
  event?: string;
  test?: boolean;
  timestamp?: string;
  metadata?: Record<string, unknown>;
  account?: { id?: string; accountId?: string };
  conversation?: { id?: string; participantId?: string; participantName?: string };
  message?: {
    id?: string;
    platform?: string;
    platformMessageId?: string | null;
    direction?: string;
    text?: string | null;
    attachments?: ZAttachment[];
    sender?: { id?: string; name?: string; phoneNumber?: string };
    source?: string;
    sentVia?: string | null;
    metadata?: Record<string, unknown>;
    sentAt?: string;
    createdAt?: string;
    timestamp?: string;
  };
}

const TIPO: Record<string, InboundMessage["contentType"]> = {
  image: "image", audio: "audio", voice: "audio", video: "video", file: "document", document: "document", sticker: "sticker",
};

// A coexistência importa até 6 meses de histórico: mensagem antiga NÃO pode acionar a IA.
const MAX_IDADE_MS = 15 * 60_000;

/** Par número → id da conversa do evento (para responder dentro da janela de 24h). */
export function zernioConversationRef(payload: unknown): { phone: string; conversationId: string } | null {
  const ev = (payload ?? {}) as ZEvent & { message?: { conversationId?: string } };
  const conversationId = ev.conversation?.id ?? ev.message?.conversationId ?? "";
  const phone = (ev.conversation?.participantId ?? "").replace(/\D/g, "");
  return conversationId && phone ? { phone, conversationId } : null;
}

/** Ids de conta citados no evento (para achar o canal). */
export function zernioAccountIds(payload: unknown): string[] {
  const ev = (payload ?? {}) as ZEvent & { accountId?: string };
  return [ev.account?.id, ev.account?.accountId, ev.accountId].filter((v): v is string => !!v);
}

/**
 * Normaliza um evento da Zernio. Devolve [] para o que não é mensagem de WhatsApp,
 * para eco do que a própria plataforma enviou e para histórico antigo.
 */
export function parseZernioWebhook(payload: unknown, channelExternalId: string): InboundMessage[] {
  const ev = (payload ?? {}) as ZEvent;
  if (ev.test) return [];
  if (ev.event !== "message.received" && ev.event !== "message.sent") return [];
  const m = ev.message;
  if (!m || (m.platform && m.platform !== "whatsapp")) return [];

  const meta = { ...(m.metadata ?? {}), ...(ev.metadata ?? {}) } as Record<string, unknown>;
  if (meta.standby) return [];

  const fromMe = ev.event === "message.sent";
  // Eco do que a própria plataforma mandou (IA/painel): já está gravado.
  if (fromMe && (m.sentVia === "api" || m.source === "cloud_api")) return [];

  const quando = m.sentAt ?? m.createdAt ?? m.timestamp ?? ev.timestamp;
  const ts = quando ? new Date(quando).getTime() : NaN;
  if (!Number.isNaN(ts) && Date.now() - ts > MAX_IDADE_MS) return [];

  const bruto = fromMe
    ? ev.conversation?.participantId ?? ""
    : m.sender?.phoneNumber ?? m.sender?.id ?? ev.conversation?.participantId ?? "";
  const from = bruto.replace(/\D/g, "");
  if (!from) return [];

  const anexo = (m.attachments ?? [])[0];
  const contentType = anexo ? TIPO[(anexo.type ?? "").toLowerCase()] ?? "document" : "text";
  const buttonId = typeof meta.interactiveId === "string" && meta.interactiveId ? meta.interactiveId : undefined;

  return [{
    channelExternalId,
    from,
    contactName: fromMe ? undefined : m.sender?.name ?? ev.conversation?.participantName ?? undefined,
    contentType,
    body: (m.text ?? "").trim() || undefined,
    mediaUrl: anexo?.url || undefined,
    externalId: m.platformMessageId ?? m.id ?? undefined,
    timestamp: Number.isNaN(ts) ? undefined : new Date(ts).toISOString(),
    buttonId,
    fromMe,
    sentByApi: false,
  }];
}
