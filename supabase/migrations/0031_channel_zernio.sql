-- Canal "zernio": API Oficial do WhatsApp em coexistência, via Zernio.
alter table public.channels drop constraint if exists channels_type_check;
alter table public.channels add constraint channels_type_check check (type = any (array['meta_cloud'::text, 'uazapi'::text, 'zernio'::text]));
