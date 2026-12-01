-- Cierra tres agujeros de permisos encontrados con supabase/tests:
--
-- 1. "profiles: insert own" dejaba que cualquier usuario logueado sin perfil
--    (p. ej. alguien que se registra con la anon key, que es pública) se
--    creara su propio perfil con cualquier rol y organización, incluso
--    role = 'superadmin'.
-- 2. "org: insert by authenticated" dejaba que cualquier usuario logueado
--    creara comercios, y protect_organization_plan() no le forzaba el plan por
--    defecto a un usuario sin perfil (current_role() null => privileged null).
-- 3. "profiles: update own" no impedía que un usuario suspendido se
--    reactivara solo cambiando su status.
--
-- La app da de alta comercios, dueños y cajeros, y cambia roles y estados,
-- siempre desde el server con la service_role key, así que esto no le afecta.

-- 1 y 2: sin altas de perfiles ni comercios por la API.
drop policy if exists "profiles: insert own" on public.profiles;
drop policy if exists "org: insert by authenticated" on public.organizations;

-- 2: un usuario sin perfil no cuenta como privilegiado.
create or replace function public.protect_organization_plan()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  privileged boolean := auth.uid() is null
    or coalesce(public.current_role() = 'superadmin', false);
begin
  if tg_op = 'INSERT' then
    if new.plan_id is null or not privileged then
      new.plan_id := (select id from public.plans where is_default limit 1);
    end if;
  elsif new.plan_id is distinct from old.plan_id and not privileged then
    raise exception 'plan_change_not_allowed' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

-- 3: por la API nadie cambia id, rol ni comercio de un perfil, y el estado
-- solo lo cambia el owner (activo) de sus propios cajeros. El server
-- (service_role, sin auth.uid()) no tiene restricciones.
create or replace function public.protect_profile_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    return new;
  end if;

  if new.id is distinct from old.id
    or new.role is distinct from old.role
    or new.organization_id is distinct from old.organization_id then
    raise exception 'profile_change_not_allowed' using errcode = 'P0001';
  end if;

  if new.status is distinct from old.status and not (
    old.role = 'employee'
    and old.organization_id = public.current_organization_id()
    and public.current_role() = 'owner'
    and public.current_profile_status() = 'active'
  ) then
    raise exception 'profile_change_not_allowed' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

drop trigger if exists profiles_protect_fields on public.profiles;
create trigger profiles_protect_fields
  before update on public.profiles
  for each row execute function public.protect_profile_fields();
