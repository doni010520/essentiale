-- Painel de relatórios lê os disparos da própria organização (antes RLS sem política = nada).
create policy disparos_select on disparos for select
  using (organization_id = current_org_id());
create policy disparo_envios_select on disparo_envios for select
  using (exists (select 1 from disparos d where d.slug = disparo_envios.campaign and d.organization_id = current_org_id()));
