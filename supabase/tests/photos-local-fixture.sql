-- Run once before photos-prepare.sql in a disposable, socket-only Staging restore.
-- Creates SQL metadata for a synthetic draft PNG. For a byte or API test, use
-- this separate fixture PNG and verify its 70 bytes and SHA-256 before copying:
-- iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOQb7/3HwAE0QKEx9eF0gAAAABJRU5ErkJggg==
-- SHA-256: 16961ea1f332e0954dc806660ae055e2223c8d26fc99a9c4b91019ebbd21e654
\set ON_ERROR_STOP on
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
set local search_path = '';

do $$
begin
  if current_user <> 'supabase_admin' or inet_server_addr() is not null
     or current_setting('listen_addresses') not in ('', '127.0.0.1')
     or current_setting('oneoftwo.pr9_local_rehearsal', true) is distinct from 'on' then
    raise exception 'Photo migration fixtures require the marked local restore over its Unix socket.';
  end if;
  if (select count(*) from auth.users) <> 2
     or (select count(*) from public.listings where publication_status = 'published' and image_path is not null) <> 1
     or (select count(*) from public.listings where publication_status = 'draft' and image_path is null) <> 1
     or (select count(*) from public.listings) <> 2
     or (select count(*) from storage.objects where bucket_id = 'listing-images') <> 1
     or not exists (select 1 from storage.buckets where id = 'listing-images' and not public)
     or to_regnamespace('oneoftwo_private') is not null
     or not public.oneoftwo_listing_writes_enabled() then
    raise exception 'Expected the original writable Staging snapshot with two accounts, two listings and one photo.';
  end if;
end
$$;

create schema oneoftwo_local_test;
revoke all on schema oneoftwo_local_test from public, anon, authenticated, service_role;

-- Compare effective rights on the existing tables, columns and routines. Newly
-- introduced API functions have independent membership-free assertions.
create view oneoftwo_local_test.browser_privileges as
with browser_roles(role_name) as (values ('anon'::name), ('authenticated'::name)),
relations as (
  select c.oid, format('%I.%I', n.nspname, c.relname) as identifier
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where (n.nspname, c.relname) in (
    ('public', 'listings'), ('public', 'oneoftwo_listing_rollout'),
    ('storage', 'objects'), ('storage', 'buckets'), ('auth', 'users')
  )
)
select b.role_name, 'table'::text as scope, r.identifier, ''::name as column_name, p.privilege,
       has_table_privilege(b.role_name, r.oid, p.privilege) as allowed
from browser_roles b cross join relations r
cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p(privilege)
union all
select b.role_name, 'column', r.identifier, a.attname, p.privilege,
       has_column_privilege(b.role_name, r.oid, a.attnum, p.privilege)
from browser_roles b cross join relations r
join pg_catalog.pg_attribute a on a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped
cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) p(privilege)
union all
select b.role_name, 'routine', format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)),
       ''::name, 'EXECUTE', has_function_privilege(b.role_name, p.oid, 'EXECUTE')
from browser_roles b cross join pg_catalog.pg_proc p
join pg_catalog.pg_namespace n on n.oid = p.pronamespace
where n.nspname in ('public', 'storage', 'auth');

create table oneoftwo_local_test.browser_privileges_before as
select * from oneoftwo_local_test.browser_privileges;
revoke all on all tables in schema oneoftwo_local_test from public, anon, authenticated, service_role;

-- Reuse an existing test owner and valid category/type. Preserve both restored
-- listings and the original published PNG's Storage metadata unchanged.
do $$
declare
  fixture_id constant uuid := '56000000-0000-4000-8000-000000000001';
  fixture_request constant uuid := '56000000-0000-4000-8000-000000000002';
  fixture_filename constant text := '56000000-0000-4000-8000-000000000003.png';
  draft public.listings%rowtype;
  fixture_path text;
begin
  select * into strict draft from public.listings where publication_status = 'draft';
  fixture_path := draft.user_id::text || '/' || fixture_filename;
  insert into storage.objects (bucket_id, name, owner, owner_id, version, metadata)
  values ('listing-images', fixture_path, draft.user_id, draft.user_id::text, gen_random_uuid()::text,
          jsonb_build_object('size', 70, 'mimetype', 'image/png', 'eTag', '"255883fdc03914271e1986d5f01b5c07"'));
  insert into public.listings (id, user_id, client_request_id, title, description, category, listing_type, publication_status, image_path)
  values (fixture_id, draft.user_id, fixture_request, 'Local photo privacy fixture', '', draft.category, draft.listing_type, 'draft', fixture_path);
end
$$;

update public.oneoftwo_listing_rollout set writes_enabled = false where singleton;
commit;
select 'PHOTO_FIXTURE_READY' as result;
