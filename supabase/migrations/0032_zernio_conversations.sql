-- Zernio: id da conversa por número. Resposta livre (janela de 24h) exige o id da conversa
-- existente; abrir conversa nova só com modelo aprovado.
create table if not exists public.zernio_conversations (
  account_id text not null,
  phone text not null,
  conversation_id text not null,
  updated_at timestamptz not null default now(),
  primary key (account_id, phone)
);
alter table public.zernio_conversations enable row level security;
