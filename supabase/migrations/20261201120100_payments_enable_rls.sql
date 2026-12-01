-- schema.sql creaba las policies de payments pero nunca activaba RLS sobre la
-- tabla. Sin RLS las policies no se aplican: cualquiera con la anon key
-- (pública, está en el navegador) podía leer los pagos de todos los comercios.
--
-- Con RLS activo:
--   - owners y cajeros ven solo los pagos de su comercio ("payments: select same org");
--   - el superadmin no ve ninguno (ver 20261201120000);
--   - anon no ve nada;
--   - la sincronización y el webhook escriben con la service_role key, que
--     ignora RLS, así que no se ven afectados.
-- Es idempotente: si ya estaba activo, no cambia nada.

alter table public.payments enable row level security;
