import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

export async function createClient() {
  const cookieStore = await cookies();

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options),
            );
          } catch {
            // Chamado de um Server Component — ignorado (middleware renova a sessão).
          }
        },
      },
    },
  );
}

// Cliente com service role (ignora RLS) — usar SOMENTE em rotas de servidor confiáveis (webhooks).
// Um cliente por processo e sem autoRefreshToken: com o refresh ligado o supabase-js deixa um
// timer vivo por cliente, e criar um por mensagem fazia a memória subir sem parar (MVF 04/11).
// Service role não tem sessão, então compartilhar é seguro.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let serviceClient: any = null;

export function createServiceClient() {
  if (!serviceClient) {
    const { createClient: createSb } = require("@supabase/supabase-js");
    serviceClient = createSb(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  }
  return serviceClient;
}
