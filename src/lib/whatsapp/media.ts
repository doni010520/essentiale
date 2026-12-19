import OpenAI, { toFile } from "openai";
import type { createServiceClient } from "@/lib/supabase/server";
import { getProvider } from "./index";
import type { Channel } from "@/lib/types";

type DB = ReturnType<typeof createServiceClient>;

const EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
  "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac",
  "video/mp4": "mp4", "video/3gpp": "3gp", "application/pdf": "pdf",
};

/** Transcreve um áudio recebido (canais que não transcrevem sozinhos, ex.: Zernio). */
async function transcrever(buf: Buffer, contentType: string): Promise<string | undefined> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return undefined;
  try {
    const ext = EXT[contentType.split(";")[0]] ?? "ogg";
    const r = await new OpenAI({ apiKey: key }).audio.transcriptions.create({
      file: await toFile(buf, `audio.${ext}`, { type: contentType.split(";")[0] }),
      model: "whisper-1",
      language: "pt",
    });
    return r.text?.trim() || undefined;
  } catch (e) {
    console.error("[media] transcrição falhou", (e as Error)?.message);
    return undefined;
  }
}

/**
 * Baixa a mídia recebida, re-hospeda no bucket público "media" do Supabase e retorna
 * a URL final + transcrição (áudio).
 * - UAZAPI: baixa/descriptografa pelo id da mensagem e já devolve a transcrição.
 * - Zernio: a mídia vem por URL autenticada (`rawUrl`), que expira; o áudio é transcrito aqui.
 * Best-effort: se falhar, devolve a URL crua.
 */
export async function storeInboundMedia(
  db: DB,
  channel: Channel,
  externalId: string | undefined,
  rawUrl?: string | null,
  contentType?: string,
): Promise<{ url?: string; transcription?: string }> {
  if (!externalId) return {};
  const provider = getProvider(channel);

  let url: string | undefined;
  let mimetype: string | undefined;
  let transcription: string | undefined;
  if (provider.downloadMedia) {
    ({ url, mimetype, transcription } = await provider.downloadMedia(externalId).catch(() => ({}) as { url?: string; mimetype?: string; transcription?: string }));
  } else if (rawUrl) {
    url = rawUrl;
  }
  if (!url) return { transcription };

  try {
    const resp = await fetch(url, { headers: provider.mediaHeaders?.(url) ?? {} });
    if (resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      const ct = resp.headers.get("content-type") || mimetype || "application/octet-stream";
      if (!transcription && (contentType === "audio" || ct.startsWith("audio/"))) transcription = await transcrever(buf, ct);
      const ext = EXT[ct.split(";")[0]] || (url.split("?")[0].split(".").pop() || "bin").slice(0, 5);
      const safeId = externalId.replace(/[^a-zA-Z0-9]/g, "").slice(-40);
      const path = `${channel.organization_id}/${safeId}.${ext}`;
      const { error } = await db.storage
        .from("media")
        .upload(path, buf, { contentType: ct, upsert: true });
      if (!error) {
        return { url: db.storage.from("media").getPublicUrl(path).data.publicUrl, transcription };
      }
    }
  } catch {
    /* mantém a URL crua */
  }
  return { url, transcription };
}
