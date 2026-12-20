-- Disparo de campanha por modelo aprovado (API Oficial): a campanha e um registro por contato.
create table if not exists disparos (
  slug text primary key,
  organization_id uuid not null,
  channel_id uuid not null,
  templates text[] not null,          -- nomes aceitos; sai pelo primeiro que estiver aprovado
  active boolean not null default true,
  hour_start int not null default 9,  -- janela de envio, horário de Brasília
  hour_end int not null default 20,
  trigger_key text not null,
  started_at timestamptz,
  finished_at timestamptz
);
create table if not exists disparo_envios (
  id bigint generated always as identity primary key,
  campaign text not null references disparos(slug),
  ord int not null default 0,
  phone text not null,
  name text,
  status text not null default 'pending', -- pending | sending | sent | failed
  template text,
  message_id text,
  error text,
  sent_at timestamptz,
  delivered_at timestamptz,
  read_at timestamptz,
  failed_at timestamptz,
  unique (campaign, phone)
);
create index if not exists disparo_envios_message_id on disparo_envios (message_id);
alter table disparos enable row level security;
alter table disparo_envios enable row level security;

-- Modelo com o primeiro nome ({{1}}) e o nome de cada contato; sem nome, o contato recebe o modelo de `templates`.
alter table disparos add column if not exists template_nome text;
alter table disparo_envios add column if not exists first_name text;
