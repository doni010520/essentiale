-- Quando o vigia avisou a equipe que o cliente está esperando na fila (um aviso por espera).
alter table conversations add column if not exists fila_avisada_em timestamptz;
