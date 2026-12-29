-- protocol_counters estava sem RLS (exposta pela API pública).
-- Só o trigger assign_protocol mexe nela: liga o RLS sem políticas
-- e faz o trigger rodar como dono (security definer), para continuar
-- funcionando quando a conversa é criada por um usuário logado.
alter table public.protocol_counters enable row level security;
revoke all on public.protocol_counters from anon, authenticated;

alter function public.assign_protocol() security definer;
alter function public.assign_protocol() set search_path = public, pg_temp;
