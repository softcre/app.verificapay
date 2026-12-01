-- El superadmin no debe poder ver los pagos de los comercios (ni el detalle
-- ni totales/cantidades). Se quita la política RLS que le daba lectura sobre
-- public.payments de cualquier organización.
--
-- Efecto: un superadmin ya no ve ninguna fila de payments (no pertenece a una
-- organización, así que "payments: select same org" tampoco le aplica), y
-- payment_stats() —security invoker— le devuelve 0.
-- Owners/cajeros y el server con service_role no se ven afectados.

drop policy if exists "payments: select all (superadmin)" on public.payments;
