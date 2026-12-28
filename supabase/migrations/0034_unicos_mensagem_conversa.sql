-- Uma mensagem por id externo e uma conversa por canal + contato.
-- Sem isso, webhook reentregue gravava a mesma mensagem duas vezes e duas mensagens
-- simultâneas de um contato novo abriam duas conversas.

-- Remove duplicatas existentes (fica a primeira gravada).
delete from messages m
using messages o
where m.external_id is not null
  and m.organization_id = o.organization_id
  and m.external_id = o.external_id
  and (m.created_at, m.id) > (o.created_at, o.id);

create unique index if not exists messages_org_external_id_uniq
  on messages (organization_id, external_id);

create unique index if not exists conversations_channel_contact_uniq
  on conversations (channel_id, contact_id);
