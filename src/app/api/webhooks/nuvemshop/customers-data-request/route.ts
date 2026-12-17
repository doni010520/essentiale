import { handleNsLgpd } from "@/lib/nuvemshop-lgpd";

export async function POST(request: Request) {
  return handleNsLgpd(request, "customers/data_request");
}
