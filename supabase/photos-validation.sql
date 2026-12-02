-- Apply after the opaque photo cutover, with writes paused. Use receipts made
-- by independently decoding the bytes of every currently attached photo.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
set local oneoftwo.photo_validation_receipts = '';

select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('oneoftwo.photo-migration', 0));
lock table public.listings, public.oneoftwo_listing_rollout,
  oneoftwo_private.listing_photo_rollout, oneoftwo_private.listing_photo_reservations
  in share row exclusive mode;
lock table storage.objects, storage.buckets in share mode;

do $validation_preflight$
begin
  if not exists (select 1 from oneoftwo_private.listing_photo_rollout where singleton and read_mode = 'opaque')
     or public.oneoftwo_listing_writes_enabled() is distinct from false
     or not exists (select 1 from public.oneoftwo_listing_rollout where singleton and cutover_complete and not writes_enabled)
     or not exists (select 1 from storage.buckets where id = 'listing-images' and not public)
     or (
       select count(*) from pg_catalog.pg_class where relrowsecurity and oid in (
         'public.listings'::regclass, 'storage.objects'::regclass, 'storage.buckets'::regclass,
         'oneoftwo_private.listing_photo_reservations'::regclass
       )
     ) <> 4 then
    raise exception 'Photo validation requires opaque mode, paused writes, a private bucket and active RLS.';
  end if;
end
$validation_preflight$;

create table if not exists oneoftwo_private.listing_photo_validations (
  path text primary key references oneoftwo_private.listing_photo_reservations(path) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  object_id uuid not null,
  object_version text not null check (object_version ~ '^[A-Za-z0-9._-]{1,128}$'),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  size bigint not null check (size between 1 and 10485760),
  mime_type text not null check (
    (path like '%.jpg' and mime_type = 'image/jpeg')
    or (path like '%.png' and mime_type = 'image/png')
    or (path like '%.webp' and mime_type = 'image/webp')
  ),
  unique (object_id, object_version)
);
alter table oneoftwo_private.listing_photo_validations enable row level security;
revoke all on oneoftwo_private.listing_photo_validations from public, anon, authenticated, service_role;

do $backfill$
declare
  receipts jsonb := nullif(current_setting('oneoftwo.photo_validation_receipts'), '')::jsonb;
begin
  if jsonb_typeof(receipts) is distinct from 'array' then
    raise exception 'Provide an array of independently decoded photo receipts.';
  end if;
  if exists (
    with receipt as (
      select * from jsonb_to_recordset(receipts) as r(
        path text, "objectId" uuid, "objectVersion" text, sha256 text, size bigint, "mimeType" text
      )
    ), attached as (
      select distinct l.image_path as path, l.user_id from public.listings l where l.image_path is not null
    )
    select 1
    from attached a full join receipt v using (path)
    left join oneoftwo_private.listing_photo_reservations r on r.path = a.path and r.owner_id = a.user_id
    left join storage.objects o on o.bucket_id = 'listing-images' and o.name = a.path
    where r.path is null or v.path is null or o.id is null
      or v."objectId" is distinct from o.id or v."objectVersion" is distinct from o.version
      or not coalesce(v."objectVersion" ~ '^[A-Za-z0-9._-]{1,128}$'
        and v.sha256 ~ '^[0-9a-f]{64}$' and v.size between 1 and 10485760
        and v."mimeType" = case split_part(v.path, '.', 2)
          when 'jpg' then 'image/jpeg' when 'png' then 'image/png' when 'webp' then 'image/webp' end, false)
      or o.metadata->>'size' is distinct from v.size::text
      or o.metadata->>'mimetype' is distinct from v."mimeType"
  ) or jsonb_array_length(receipts) <> (
    select count(distinct image_path) from public.listings where image_path is not null
  ) then
    raise exception 'Photo validation receipts do not match the live immutable object identities.';
  end if;

  insert into oneoftwo_private.listing_photo_validations(path, owner_id, object_id, object_version, sha256, size, mime_type)
  select v.path, r.owner_id, v."objectId", v."objectVersion", v.sha256, v.size, v."mimeType"
  from jsonb_to_recordset(receipts) as v(
    path text, "objectId" uuid, "objectVersion" text, sha256 text, size bigint, "mimeType" text
  )
  join oneoftwo_private.listing_photo_reservations r on r.path = v.path
  on conflict (path) do nothing;

  if exists (
    select 1 from jsonb_to_recordset(receipts) as r(
      path text, "objectId" uuid, "objectVersion" text, sha256 text, size bigint, "mimeType" text
    )
    join oneoftwo_private.listing_photo_validations v on v.path = r.path
    where (v.object_id, v.object_version, v.sha256, v.size, v.mime_type)
      is distinct from (r."objectId", r."objectVersion", r.sha256, r.size, r."mimeType")
  ) then
    raise exception 'Existing photo validation records cannot be replaced.';
  end if;
end
$backfill$;

-- Check the row already inspected by Storage RLS, avoiding a recursive read
-- of storage.objects. The helper is inaccessible through the public API.
create or replace function oneoftwo_private.can_read_verified_listing_photo(
  object_path text, object_id uuid, object_version text, object_size text, object_mime text
)
returns boolean
language sql
stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from oneoftwo_private.listing_photo_validations v
    join oneoftwo_private.listing_photo_reservations r on r.path = v.path and r.owner_id = v.owner_id
    where v.owner_id = (select auth.uid())
      and (v.path, v.object_id, v.object_version, v.size::text, v.mime_type) = ($1, $2, $3, $4, $5)
  );
$$;
revoke all on function oneoftwo_private.can_read_verified_listing_photo(text, uuid, text, text, text)
from public, anon, authenticated, service_role;
grant execute on function oneoftwo_private.can_read_verified_listing_photo(text, uuid, text, text, text)
to anon, authenticated;

create or replace function oneoftwo_private.listing_photo_has_verified_object(photo_path text, photo_owner uuid)
returns boolean
language sql
stable security invoker
set search_path = ''
as $$
  select exists (
    select 1 from oneoftwo_private.listing_photo_validations v
    join oneoftwo_private.listing_photo_reservations r on r.path = v.path and r.owner_id = v.owner_id
    join storage.objects o on o.bucket_id = 'listing-images' and o.name = v.path
      and (o.id, o.version, o.metadata->>'size', o.metadata->>'mimetype')
        = (v.object_id, v.object_version, v.size::text, v.mime_type)
    where v.path = $1 and v.owner_id = $2
  );
$$;
revoke all on function oneoftwo_private.listing_photo_has_verified_object(text, uuid)
from public, anon, authenticated, service_role;

-- Empty means the caller does not have the requested reservation. A single
-- row with a null ID means the server can create that key with upsert disabled.
-- An attested key whose object disappeared or changed is retired. Even the
-- uploader must never reuse it, since earlier signed URLs can still exist.
create or replace function public.oneoftwo_listing_upload_ticket(upload_path text, upload_owner uuid)
returns table(object_id uuid, object_version text, verified_sha256 text)
language sql
stable security definer
set search_path = ''
as $$
  select o.id, o.version, v.sha256
  from oneoftwo_private.listing_photo_reservations r
  left join storage.objects o on o.bucket_id = 'listing-images' and o.name = r.path
  left join oneoftwo_private.listing_photo_validations v on v.path = r.path
  where r.path = $1 and r.owner_id = $2
    and (select public.oneoftwo_listing_writes_enabled())
    and exists (select 1 from oneoftwo_private.listing_photo_rollout where singleton and read_mode = 'opaque')
    and (v.path is null or (v.owner_id, v.object_id, v.object_version, v.size::text, v.mime_type)
      = (r.owner_id, o.id, o.version, o.metadata->>'size', o.metadata->>'mimetype'));
$$;
revoke all on function public.oneoftwo_listing_upload_ticket(text, uuid)
from public, anon, authenticated, service_role;
grant execute on function public.oneoftwo_listing_upload_ticket(text, uuid) to service_role;

-- The trusted decoder reads and verifies the bytes before supplying this
-- exact identity. Completion is idempotent and cannot replace an attestation.
create or replace function public.oneoftwo_complete_listing_upload(
  upload_path text, upload_owner uuid, upload_object_id uuid, upload_object_version text,
  upload_sha256 text, upload_bytes bigint, upload_mime text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not coalesce(upload_sha256 ~ '^[0-9a-f]{64}$' and upload_object_id is not null
    and upload_object_version ~ '^[A-Za-z0-9._-]{1,128}$' and upload_bytes between 1 and 10485760
    and upload_mime = case split_part(upload_path, '.', 2)
      when 'jpg' then 'image/jpeg' when 'png' then 'image/png' when 'webp' then 'image/webp' end, false) then
    return false;
  end if;

  perform 1 from public.oneoftwo_listing_rollout where singleton and writes_enabled for share;
  if not found or public.oneoftwo_listing_writes_enabled() is distinct from true then
    return false;
  end if;
  perform 1 from oneoftwo_private.listing_photo_rollout where singleton and read_mode = 'opaque' for share;
  if not found then
    return false;
  end if;

  perform 1 from oneoftwo_private.listing_photo_reservations r
  join storage.objects o on o.bucket_id = 'listing-images' and o.name = r.path
  where r.path = upload_path and r.owner_id = upload_owner
    and (o.id, o.version, o.metadata->>'size', o.metadata->>'mimetype')
      = (upload_object_id, upload_object_version, upload_bytes::text, upload_mime)
  for share of r, o;
  if not found then return false; end if;

  insert into oneoftwo_private.listing_photo_validations(path, owner_id, object_id, object_version, sha256, size, mime_type)
  values (upload_path, upload_owner, upload_object_id, upload_object_version, upload_sha256, upload_bytes, upload_mime)
  on conflict (path) do nothing;
  return exists (
    select 1 from oneoftwo_private.listing_photo_validations v
    where (v.path, v.owner_id, v.object_id, v.object_version, v.sha256, v.size, v.mime_type)
      = (upload_path, upload_owner, upload_object_id, upload_object_version, upload_sha256, upload_bytes, upload_mime)
  );
end
$$;
revoke all on function public.oneoftwo_complete_listing_upload(text, uuid, uuid, text, text, bigint, text)
from public, anon, authenticated, service_role;
grant execute on function public.oneoftwo_complete_listing_upload(text, uuid, uuid, text, text, bigint, text)
to service_role;

create or replace function oneoftwo_private.enforce_listing_photo_validation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.image_url is not null or (new.image_path is not null and
    not oneoftwo_private.listing_photo_has_verified_object(new.image_path, new.user_id)) then
    raise exception 'Listing photo is unavailable.' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke all on function oneoftwo_private.enforce_listing_photo_validation() from public, anon, authenticated, service_role;
drop trigger if exists oneoftwo_listings_verified_photo_check on public.listings;
create trigger oneoftwo_listings_verified_photo_check
  before insert or update on public.listings
  for each row execute function oneoftwo_private.enforce_listing_photo_validation();

-- Adding restrictive policies keeps older guards in force. A browser token
-- can never create, update, replace, move or remove an object in this bucket.
drop policy if exists oneoftwo_listing_images_verified_read on storage.objects;
create policy oneoftwo_listing_images_verified_read on storage.objects as restrictive
  for select to anon, authenticated
  using (bucket_id <> 'listing-images' or oneoftwo_private.can_read_verified_listing_photo(
    name, id, version, metadata->>'size', metadata->>'mimetype'
  ));
drop policy if exists oneoftwo_listing_images_server_insert on storage.objects;
create policy oneoftwo_listing_images_server_insert on storage.objects as restrictive
  for insert to anon, authenticated with check (bucket_id <> 'listing-images');
drop policy if exists oneoftwo_listing_images_server_update on storage.objects;
create policy oneoftwo_listing_images_server_update on storage.objects as restrictive
  for update to anon, authenticated
  using (bucket_id <> 'listing-images') with check (bucket_id <> 'listing-images');
drop policy if exists oneoftwo_listing_images_server_delete on storage.objects;
create policy oneoftwo_listing_images_server_delete on storage.objects as restrictive
  for delete to anon, authenticated using (bucket_id <> 'listing-images');

create or replace function public.oneoftwo_published_listing_photo_paths(listing_ids uuid[])
returns table (id uuid, image_path text)
language sql
stable security definer
set search_path = ''
as $$
  select l.id, l.image_path::text
  from public.listings l
  where l.id = any(case when pg_catalog.array_ndims(listing_ids) = 1
    and pg_catalog.cardinality(listing_ids) between 1 and 50
    then listing_ids else array[]::uuid[] end)
    and exists (select 1 from oneoftwo_private.listing_photo_rollout where singleton and read_mode = 'opaque')
    and l.publication_status = 'published'
    and oneoftwo_private.listing_photo_has_verified_object(l.image_path, l.user_id);
$$;
revoke all on function public.oneoftwo_published_listing_photo_paths(uuid[])
from public, anon, authenticated, service_role;
grant execute on function public.oneoftwo_published_listing_photo_paths(uuid[]) to service_role;

do $validation_privileges$
declare
  browser_role name;
  ledger_role name;
  server_rpc regprocedure;
begin
  foreach server_rpc in array array[
    'public.oneoftwo_listing_upload_ticket(text,uuid)'::regprocedure,
    'public.oneoftwo_complete_listing_upload(text,uuid,uuid,text,text,bigint,text)'::regprocedure,
    'public.oneoftwo_published_listing_photo_paths(uuid[])'::regprocedure
  ] loop
    if not has_function_privilege('service_role', server_rpc, 'EXECUTE')
       or has_function_privilege('service_role', server_rpc, 'EXECUTE WITH GRANT OPTION')
       or has_function_privilege('anon', server_rpc, 'EXECUTE')
       or has_function_privilege('authenticated', server_rpc, 'EXECUTE') then
      raise exception 'Unexpected permissions on a server-only photo RPC.';
    end if;
  end loop;
  foreach ledger_role in array array['anon'::name, 'authenticated'::name, 'service_role'::name] loop
    if has_any_column_privilege(ledger_role, 'oneoftwo_private.listing_photo_validations', 'SELECT')
       or has_any_column_privilege(ledger_role, 'oneoftwo_private.listing_photo_validations', 'INSERT')
       or has_any_column_privilege(ledger_role, 'oneoftwo_private.listing_photo_validations', 'UPDATE')
       or has_table_privilege(ledger_role, 'oneoftwo_private.listing_photo_validations', 'DELETE')
       or has_table_privilege(ledger_role, 'oneoftwo_private.listing_photo_validations', 'TRUNCATE') then
      raise exception 'Unexpected direct grants on private photo validation records.';
    end if;
  end loop;
  foreach browser_role in array array['anon'::name, 'authenticated'::name] loop
    if pg_has_role(browser_role, 'service_role', 'SET')
       or has_schema_privilege(browser_role, 'oneoftwo_private', 'USAGE')
       or has_schema_privilege(browser_role, 'oneoftwo_private', 'CREATE')
       or has_table_privilege(browser_role, 'storage.objects', 'TRUNCATE')
       or has_table_privilege(browser_role, 'storage.buckets', 'TRUNCATE')
       or has_table_privilege(browser_role, 'public.listings', 'TRUNCATE')
       or has_column_privilege(browser_role, 'public.listings', 'image_path', 'SELECT')
       or has_column_privilege(browser_role, 'public.listings', 'image_url', 'SELECT')
       or has_column_privilege(browser_role, 'public.listings', 'user_id', 'SELECT')
       or exists (select 1 from pg_roles where rolname = browser_role and (rolsuper or rolbypassrls))
       or exists (
         select 1 from pg_class where oid in ('storage.objects'::regclass, 'storage.buckets'::regclass,
           'public.listings'::regclass, 'oneoftwo_private.listing_photo_validations'::regclass)
         and pg_has_role(browser_role, relowner, 'MEMBER')
       ) then
      raise exception 'Browser role % could bypass photo validation.', browser_role;
    end if;
  end loop;
  if exists (
    select 1 from public.listings l
    where l.image_url is not null or (l.image_path is not null and
      not oneoftwo_private.listing_photo_has_verified_object(l.image_path, l.user_id))
  ) then
    raise exception 'An attached photo lacks a matching immutable validation record.';
  end if;
end
$validation_privileges$;

notify pgrst, 'reload schema';
commit;
