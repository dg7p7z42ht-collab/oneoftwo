-- Expand OneOfTwo's private listing-images bucket to accept reserved opaque keys.
-- Run only in a verified Staging project. Keeps the current listing write gate
-- and both legacy read and upload paths working during the compatibility phase.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('oneoftwo.photo-migration', 0));

do $$
begin
  if to_regclass('oneoftwo_private.listing_photo_validations') is not null then
    raise exception 'Photo validation is already installed. Do not reinstall the compatibility reader.';
  end if;
  if not exists (
    select 1 from storage.buckets where id = 'listing-images' and not public
  ) or to_regprocedure('public.oneoftwo_listing_writes_enabled()') is null then
    raise exception 'Apply the listing rollout first and verify its bucket is private.';
  end if;
  if exists (
    select 1 from pg_catalog.pg_class
    where oid = any(array['storage.objects'::regclass, 'storage.buckets'::regclass,
                          'public.listings'::regclass]) and not relrowsecurity
  ) then
    raise exception 'Row security must be active on listings and Storage tables.';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_attribute
    where attrelid = 'public.listings'::regclass and attname = 'id'
      and atttypid = 'uuid'::regtype and not attisdropped
  ) then
    raise exception 'The photo manifest and public reader require UUID listing IDs.';
  end if;
  if (
    select count(*) from pg_catalog.pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and permissive = 'RESTRICTIVE'
      and roles @> array['anon', 'authenticated']::name[]
      and roles <@ array['anon', 'authenticated']::name[]
      and (policyname, cmd) in (
        ('oneoftwo_listing_images_read_guard', 'SELECT'),
        ('oneoftwo_listing_images_insert_guard', 'INSERT'),
        ('oneoftwo_listing_images_update_guard', 'UPDATE'),
        ('oneoftwo_listing_images_delete_guard', 'DELETE')
      )
  ) <> 4 then
    raise exception 'Expected restrictive listing-images policies are missing or different.';
  end if;
end
$$;

create schema if not exists oneoftwo_private;
revoke all on schema oneoftwo_private from public, anon, authenticated;

create table if not exists oneoftwo_private.listing_photo_reservations (
  path text primary key check (
    path ~ '^photos/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](jpg|png|webp)$'
  ),
  owner_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table oneoftwo_private.listing_photo_reservations enable row level security;
revoke all on table oneoftwo_private.listing_photo_reservations from public, anon, authenticated;

create table if not exists oneoftwo_private.listing_photo_rollout (
  singleton boolean primary key default true check (singleton),
  read_mode text not null default 'legacy' check (read_mode in ('legacy', 'opaque'))
);
alter table oneoftwo_private.listing_photo_rollout enable row level security;
revoke all on table oneoftwo_private.listing_photo_rollout from public, anon, authenticated;
insert into oneoftwo_private.listing_photo_rollout (singleton)
values (true) on conflict (singleton) do nothing;

create or replace function public.oneoftwo_listing_photo_read_mode()
returns text
language sql
stable security definer
set search_path = ''
as $$
  select coalesce((
    select r.read_mode from oneoftwo_private.listing_photo_rollout as r where r.singleton
  ), 'opaque');
$$;
revoke all on function public.oneoftwo_listing_photo_read_mode() from public, anon, authenticated;
grant execute on function public.oneoftwo_listing_photo_read_mode() to anon, authenticated;

-- service_role bypasses RLS. Let the server resolve published photos through
-- this bounded lookup without granting direct access to any listing columns.
create or replace function public.oneoftwo_published_listing_photo_paths(listing_ids uuid[])
returns table (id uuid, image_path text)
language sql
stable security definer
set search_path = ''
as $$
  select l.id, l.image_path::text
  from public.listings as l
  where l.id = any(case when pg_catalog.array_ndims(listing_ids) = 1
    and pg_catalog.cardinality(listing_ids) between 1 and 50
    then listing_ids else array[]::uuid[] end)
    and (select public.oneoftwo_listing_photo_read_mode()) = 'opaque'
    and l.publication_status = 'published'
    and l.image_path ~ '^photos/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}[.](jpg|png|webp)$';
$$;
revoke all on function public.oneoftwo_published_listing_photo_paths(uuid[])
from public, anon, authenticated, service_role;
grant execute on function public.oneoftwo_published_listing_photo_paths(uuid[]) to service_role;

create or replace function public.oneoftwo_reserve_listing_photo(extension text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := auth.uid();
  reserved_path text;
begin
  if caller is null or not public.oneoftwo_listing_writes_enabled() then
    raise exception 'Listing photo uploads are unavailable.' using errcode = '42501';
  end if;
  if extension is null or extension not in ('jpg', 'png', 'webp') then
    raise exception 'Unsupported listing photo extension.' using errcode = '22023';
  end if;

  reserved_path := 'photos/' || pg_catalog.gen_random_uuid()::text || '.' || extension;
  insert into oneoftwo_private.listing_photo_reservations (path, owner_id)
  values (reserved_path, caller);
  return reserved_path;
end
$$;
revoke all on function public.oneoftwo_reserve_listing_photo(text) from public, anon, authenticated;
grant execute on function public.oneoftwo_reserve_listing_photo(text) to authenticated;

-- RLS calls this boolean probe. It discloses only the caller's own reservations,
-- and always returns false for a guest.
create or replace function public.oneoftwo_listing_photo_owned(path text)
returns boolean
language sql
stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from oneoftwo_private.listing_photo_reservations as r
    where r.path = $1 and r.owner_id = (select auth.uid())
  );
$$;
revoke all on function public.oneoftwo_listing_photo_owned(text) from public, anon, authenticated;
grant execute on function public.oneoftwo_listing_photo_owned(text) to anon, authenticated;

-- Preserve caller RLS for the legacy public lookup. PL/pgSQL avoids planning
-- the listing query in opaque mode, where its columns are no longer granted.
create or replace function oneoftwo_private.listing_photo_is_legacy_public(path text)
returns boolean
language plpgsql
stable security invoker
set search_path = ''
as $$
begin
  if public.oneoftwo_listing_photo_read_mode() <> 'legacy' then
    return false;
  end if;
  return exists (
    select 1 from public.listings as l
    where l.image_path = $1 and l.publication_status = 'published'
  );
end
$$;
revoke all on function oneoftwo_private.listing_photo_is_legacy_public(text) from public, anon, authenticated;
grant execute on function oneoftwo_private.listing_photo_is_legacy_public(text) to anon, authenticated;

-- Cleanup must account for all references, even if caller RLS hides one.
create or replace function oneoftwo_private.owned_listing_photo_is_unreferenced(path text)
returns boolean
language sql
stable security definer
set search_path = ''
as $$
  -- Keep automatic cleanup on the legacy path only. Opaque objects can only
  -- be retired during separate maintenance with attachment writes paused.
  select (select public.oneoftwo_listing_photo_read_mode()) = 'legacy'
    and split_part($1, '/', 1) = (select auth.uid())::text
    and not exists (select 1 from public.listings as l where l.image_path = $1);
$$;
revoke all on function oneoftwo_private.owned_listing_photo_is_unreferenced(text) from public, anon, authenticated;
grant execute on function oneoftwo_private.owned_listing_photo_is_unreferenced(text) to anon, authenticated;

do $$
declare
  browser_role name;
begin
  for browser_role in select unnest(array['anon'::name, 'authenticated'::name]) loop
    if exists (
      select 1 from pg_catalog.pg_roles
      where rolname = browser_role and (rolsuper or rolbypassrls)
    ) or exists (
      select 1 from pg_catalog.pg_class
      where oid = any(array[
        'storage.objects'::regclass, 'storage.buckets'::regclass, 'public.listings'::regclass,
        'oneoftwo_private.listing_photo_reservations'::regclass,
        'oneoftwo_private.listing_photo_rollout'::regclass
      ]) and pg_has_role(browser_role, pg_get_userbyid(relowner), 'MEMBER')
    ) or has_table_privilege(browser_role, 'storage.objects', 'TRUNCATE')
      or has_table_privilege(browser_role, 'storage.buckets', 'TRUNCATE') then
      raise exception 'Browser role % could bypass listing photo row security.', browser_role;
    end if;
    if has_schema_privilege(browser_role, 'oneoftwo_private', 'USAGE')
      or has_schema_privilege(browser_role, 'oneoftwo_private', 'CREATE')
      or has_any_column_privilege(browser_role, 'oneoftwo_private.listing_photo_reservations', 'SELECT')
      or has_any_column_privilege(browser_role, 'oneoftwo_private.listing_photo_reservations', 'INSERT')
      or has_any_column_privilege(browser_role, 'oneoftwo_private.listing_photo_reservations', 'UPDATE')
      or has_table_privilege(browser_role, 'oneoftwo_private.listing_photo_reservations', 'DELETE')
      or has_table_privilege(browser_role, 'oneoftwo_private.listing_photo_reservations', 'TRUNCATE')
      or has_any_column_privilege(browser_role, 'oneoftwo_private.listing_photo_rollout', 'SELECT')
      or has_any_column_privilege(browser_role, 'oneoftwo_private.listing_photo_rollout', 'INSERT')
      or has_any_column_privilege(browser_role, 'oneoftwo_private.listing_photo_rollout', 'UPDATE')
      or has_table_privilege(browser_role, 'oneoftwo_private.listing_photo_rollout', 'DELETE')
      or has_table_privilege(browser_role, 'oneoftwo_private.listing_photo_rollout', 'TRUNCATE') then
      raise exception 'Unexpected browser access to the private photo registry for %.', browser_role;
    end if;
  end loop;
  if has_function_privilege('anon', 'public.oneoftwo_reserve_listing_photo(text)', 'EXECUTE') then
    raise exception 'Anonymous access to the photo reservation function remains enabled.';
  end if;
  if has_function_privilege('anon', 'public.oneoftwo_published_listing_photo_paths(uuid[])', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.oneoftwo_published_listing_photo_paths(uuid[])', 'EXECUTE')
     or pg_has_role('anon', 'service_role', 'SET')
     or pg_has_role('authenticated', 'service_role', 'SET')
     or not has_schema_privilege('service_role', 'public', 'USAGE')
     or not has_function_privilege('service_role', 'public.oneoftwo_published_listing_photo_paths(uuid[])', 'EXECUTE')
     or has_function_privilege('service_role', 'public.oneoftwo_published_listing_photo_paths(uuid[])', 'EXECUTE WITH GRANT OPTION') then
    raise exception 'Unexpected permissions on the server-only photo lookup.';
  end if;
  if exists (
    select 1 from public.listings as l
    where l.image_path like 'photos/%' and not exists (
      select 1
      from oneoftwo_private.listing_photo_reservations as r
      join storage.objects as o on o.bucket_id = 'listing-images' and o.name = r.path
      where r.path = l.image_path and r.owner_id = l.user_id
    )
  ) then
    raise exception 'An existing opaque photo lacks its verified object or ownership reservation.';
  end if;
end
$$;

alter table public.listings drop constraint if exists oneoftwo_listings_image_path_owner;
alter table public.listings add constraint oneoftwo_listings_image_path_owner check (
  image_path is null or (
    user_id is not null and (
      image_path ~ ('^' || user_id::text || '/[0-9a-f-]{36}[.](jpg|png|webp)$')
      or image_path ~ '^photos/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](jpg|png|webp)$'
    )
  )
) not valid;
alter table public.listings validate constraint oneoftwo_listings_image_path_owner;

-- Keep attachment checks out of the listings RLS predicate. Storage SELECT
-- consults listings; this definer trigger checks actual metadata without
-- recursive caller RLS and requires the reservation to match the listing owner.
create or replace function oneoftwo_private.validate_listing_photo_attachment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.image_path is not distinct from old.image_path
      and new.image_url is not distinct from old.image_url
      and new.user_id is not distinct from old.user_id then
      return new;
    end if;
  end if;
  if public.oneoftwo_listing_photo_read_mode() = 'opaque'
    and (new.image_url is not null or (new.image_path is not null and new.image_path not like 'photos/%')) then
    raise exception 'Reload OneOfTwo before changing or adding this listing photo.' using errcode = '42501';
  end if;
  if new.image_path is null then
    return new;
  end if;
  if new.image_path like 'photos/%' and not exists (
    select 1 from oneoftwo_private.listing_photo_reservations as r
    where r.path = new.image_path and r.owner_id = new.user_id
  ) then
    raise exception 'Listing photo is unavailable.' using errcode = '42501';
  end if;
  if not exists (
    select 1 from storage.objects as o
    where o.bucket_id = 'listing-images' and o.name = new.image_path
  ) then
    raise exception 'Listing photo is unavailable.' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke all on function oneoftwo_private.validate_listing_photo_attachment() from public, anon, authenticated;
drop trigger if exists oneoftwo_listings_photo_attachment_check on public.listings;
create trigger oneoftwo_listings_photo_attachment_check
  before insert or update of image_path, image_url, user_id on public.listings
  for each row execute function oneoftwo_private.validate_listing_photo_attachment();

-- Keep legacy object read/delete authorization during the transition. The new
-- path has no owner prefix and is authorized through the reservation.
alter policy oneoftwo_listing_images_read_guard on storage.objects
  using (
    bucket_id <> 'listing-images'
    or public.oneoftwo_listing_photo_owned(name)
    or (
      (select public.oneoftwo_listing_photo_read_mode()) = 'legacy'
      and (
        split_part(name, '/', 1) = (select auth.uid())::text
        or oneoftwo_private.listing_photo_is_legacy_public(name)
      )
    )
  );

alter policy oneoftwo_listing_images_insert_guard on storage.objects
  with check (
    bucket_id <> 'listing-images'
    or (
      (select public.oneoftwo_listing_writes_enabled())
      and (
        (
          (select public.oneoftwo_listing_photo_read_mode()) = 'legacy'
          and name ~ ('^' || (select auth.uid())::text || '/[0-9a-f-]{36}[.](jpg|png|webp)$')
        )
        or public.oneoftwo_listing_photo_owned(name)
      )
    )
  );

alter policy oneoftwo_listing_images_update_guard on storage.objects
  using (bucket_id <> 'listing-images')
  with check (bucket_id <> 'listing-images');

alter policy oneoftwo_listing_images_delete_guard on storage.objects
  using (
    bucket_id <> 'listing-images'
    or (
      (select public.oneoftwo_listing_writes_enabled())
      and oneoftwo_private.owned_listing_photo_is_unreferenced(name)
    )
  );

notify pgrst, 'reload schema';
commit;
