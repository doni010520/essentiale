import { NextResponse, after } from "next/server";
import { verifyNsHmac, handleNsOrderEvent } from "@/lib/nuvemshop";

// Avisos de pedido da Nuvemshop (order/created, order/paid). O corpo traz só
// { store_id, event, id }; a Nuvemshop exige resposta 2XX em até 3s, então o
// trabalho (buscar o pedido e avisar a equipe) roda depois da resposta.
export async function POST(request: Request) {
  const raw = await request.text();
  if (!verifyNsHmac(raw, request.headers.get("x-linkedstore-hmac-sha256"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  let body: { store_id?: number | string; event?: string; id?: number | string } = {};
  try { body = JSON.parse(raw); } catch { /* corpo inválido: responde ok e ignora */ }
  if (body.store_id && body.id && typeof body.event === "string" && body.event.startsWith("order/")) {
    const { store_id, event, id } = body;
    after(() => handleNsOrderEvent(String(store_id), event, id).catch((e) => console.error("nuvemshop order event", e)));
  }
  return NextResponse.json({ ok: true });
}
