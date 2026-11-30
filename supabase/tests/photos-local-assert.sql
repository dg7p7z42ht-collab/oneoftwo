-- Run only against the disposable restore seeded by photos-local-fixture.sql.
-- Opaque mode is the default. Use psql -v opaque_mode=false to check the legacy
-- compatibility state, including after a cutover rejected by its transaction.
\set ON_ERROR_STOP on
\if :{?opaque_mode}
\else
\set opaque_mode true
\endif

begin read only;
set local statement_timeout = '30s';
set local search_path = '';
set local oneoftwo.local_test_opaque = :'opaque_mode';

do $$
declare
  opaque boolean := current_setting('oneoftwo.local_test_opaque')::boolean;
  fixture_id constant uuid := '56000000-0000-4000-8000-000000000001';
  invented_id constant uuid := '56000000-0000-4000-8000-000000000005';
  fixture public.listings%rowtype;
  published public.listings%rowtype;
  second_user uuid;
  legacy_published_path text;
  legacy_draft_path text;
  actor record;
  matches boolean;
  row_count bigint;
begin
  if current_user <> 'supabase_admin' or inet_server_addr() is not null
     or current_setting('listen_addresses') not in ('', '127.0.0.1')
     or current_setting('oneoftwo.pr9_local_rehearsal', true) is distinct from 'on' then
    raise exception 'Photo migration tests require the marked local restore over its Unix socket.';
  end if;
  select * into strict fixture from public.listings where id = fixture_id and publication_status = 'draft' and image_path is not null;
  select * into strict published from public.listings where publication_status = 'published' and image_path is not null;
  select id into strict second_user from auth.users where id <> fixture.user_id;

  if (select count(*) from public.listings) <> 3
     or (select count(*) from public.listings where publication_status = 'draft') <> 2
     or public.oneoftwo_listing_photo_read_mode() is distinct from (case when opaque then 'opaque' else 'legacy' end)
     or public.oneoftwo_listing_writes_enabled()
     or not exists (select 1 from public.oneoftwo_listing_rollout where singleton and not writes_enabled and cutover_complete)
     or not exists (select 1 from storage.buckets where id = 'listing-images' and not public) then
    raise exception 'Listing count or the protected rollout state changed unexpectedly.';
  end if;
  if opaque then
    if exists (
      select 1 from public.listings l
      where l.image_url is not null or (l.image_path is not null and (
        l.image_path !~ '^photos/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}[.](jpg|png|webp)$'
        or exists (select 1 from auth.users u where strpos(l.image_path, u.id::text) > 0)
      ))
    ) then
      raise exception 'An owner identifier or legacy URL remains on an opaque listing.';
    end if;
    select source_path into strict legacy_published_path
    from oneoftwo_private.listing_photo_migration where listing_id = published.id;
    select source_path into strict legacy_draft_path
    from oneoftwo_private.listing_photo_migration where listing_id = fixture.id;
    if not exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = legacy_published_path)
       or not exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = legacy_draft_path) then
      raise exception 'An original Storage object was lost during the cutover.';
    end if;
  elsif split_part(fixture.image_path, '/', 1) <> fixture.user_id::text
     or split_part(published.image_path, '/', 1) <> published.user_id::text
     or not exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = fixture.image_path)
     or not exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = published.image_path) then
    raise exception 'The legacy references do not match the pre-cutover state.';
  end if;

  if exists (
    with expected as (
      select role_name, scope, identifier, column_name, privilege,
        case when opaque and scope = 'column' and identifier = 'public.listings'
          and column_name in ('image_path', 'image_url') and privilege = 'SELECT' then false else allowed end as allowed
      from oneoftwo_local_test.browser_privileges_before
    ), actual as (
      select p.* from oneoftwo_local_test.browser_privileges p
      where p.scope <> 'routine' or exists (select 1 from expected e where e.scope = p.scope and e.identifier = p.identifier)
    )
    (select * from actual except select * from expected)
    union all
    (select * from expected except select * from actual)
  ) then
    raise exception 'Unexpected effective browser grant on a pre-existing table, column or routine.';
  end if;

  if not has_function_privilege('service_role', 'public.oneoftwo_published_listing_photo_paths(uuid[])', 'EXECUTE')
     or has_any_column_privilege('service_role', 'public.listings', 'SELECT')
     or has_schema_privilege('anon', 'oneoftwo_private', 'USAGE')
     or has_schema_privilege('authenticated', 'oneoftwo_private', 'USAGE')
     or has_function_privilege('anon', 'public.oneoftwo_published_listing_photo_paths(uuid[])', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.oneoftwo_published_listing_photo_paths(uuid[])', 'EXECUTE') then
    raise exception 'Signer access is not limited to service execution of the dedicated function.';
  end if;

  set local role service_role;
  begin
    perform l.id, l.image_path, l.publication_status from public.listings l limit 1;
    raise exception 'The service role can query listing rows directly.';
  exception when insufficient_privilege then null;
  end;
  select count(*), coalesce(bool_and(r.id = published.id and r.image_path = published.image_path
    and (to_jsonb(r) - array['id','image_path']) = '{}'::jsonb), false)
  into row_count, matches
  from public.oneoftwo_published_listing_photo_paths(array[published.id, fixture.id, invented_id, published.id, null]) r;
  if (opaque and (row_count <> 1 or not matches)) or (not opaque and row_count <> 0) then
    raise exception 'The signer returned a draft, legacy path, extra fields or an unexpected published mapping.';
  end if;
  if exists (select 1 from public.oneoftwo_published_listing_photo_paths(array[]::uuid[]))
     or exists (select 1 from public.oneoftwo_published_listing_photo_paths(null::uuid[])) then
    raise exception 'The signer returned rows without listing IDs.';
  end if;
  begin
    if exists (select 1 from public.oneoftwo_published_listing_photo_paths(array_fill(published.id, array[51]))) then
      raise exception 'The signer accepted an oversized request.';
    end if;
  exception when invalid_parameter_value then null;
  end;
  reset role;

  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  set local role anon;
  if (select count(id) from public.listings) <> 1
     or exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = fixture.image_path)
     or exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = legacy_published_path)
     or (exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = published.image_path)) = opaque then
    raise exception 'Unexpected guest visibility of listings or photo metadata.';
  end if;
  begin
    perform public.oneoftwo_published_listing_photo_paths(array[published.id]);
    raise exception 'Guest can invoke the server-only function.';
  exception when insufficient_privilege then null;
  end;
  reset role;

  for actor in select * from (values (fixture.user_id, true), (second_user, false)) a(user_id, owns_draft) loop
    perform set_config('request.jwt.claim.sub', actor.user_id::text, true);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', actor.user_id, 'role', 'authenticated')::text, true);
    set local role authenticated;
    if (exists (select 1 from public.listings where id = fixture.id)) is distinct from actor.owns_draft
       or (exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = fixture.image_path)) is distinct from actor.owns_draft
       or exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = legacy_draft_path)
       or (exists (select 1 from public.oneoftwo_listing_for_edit(fixture.client_request_id) r where r.image_path = fixture.image_path)) is distinct from actor.owns_draft then
      raise exception 'Draft listing, editor or photo access does not match the signed-in account.';
    end if;
    begin
      perform public.oneoftwo_published_listing_photo_paths(array[published.id, fixture.id]);
      raise exception 'A signed-in browser can invoke the server-only function.';
    exception when insufficient_privilege then null;
    end;
    reset role;
  end loop;
end
$$;
rollback;

-- Use an ordinary transaction to distinguish write-gate enforcement from a
-- database-wide READ ONLY error. The temporary test reservation is rolled back.
begin;
set local statement_timeout = '30s';
set local search_path = '';
do $$
declare
  fixture_id constant uuid := '56000000-0000-4000-8000-000000000001';
  unused_path constant text := 'photos/56000000-0000-4000-8000-000000000004.png';
  owner_uuid uuid;
  changed bigint;
begin
  if current_user <> 'supabase_admin' or inet_server_addr() is not null
     or current_setting('listen_addresses') not in ('', '127.0.0.1')
     or current_setting('oneoftwo.pr9_local_rehearsal', true) is distinct from 'on'
     or public.oneoftwo_listing_writes_enabled()
     or not has_table_privilege('authenticated', 'storage.objects', 'INSERT') then
    raise exception 'Closed write gate and a marked local restore are required.';
  end if;
  select user_id into strict owner_uuid from public.listings where id = fixture_id;
  insert into oneoftwo_private.listing_photo_reservations (path, owner_id) values (unused_path, owner_uuid);
  perform set_config('request.jwt.claim.sub', owner_uuid::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', owner_uuid, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    perform public.oneoftwo_reserve_listing_photo('png');
    raise exception 'The pause allowed a new reservation.';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into storage.objects (bucket_id, name) values ('listing-images', unused_path);
    raise exception 'The pause allowed an upload to a matching reservation.';
  exception when insufficient_privilege then null;
  end;
  update public.listings set title = 'Unexpected local update' where id = fixture_id;
  get diagnostics changed = row_count;
  if changed <> 0 then raise exception 'The pause allowed an owner listing update.'; end if;
  reset role;
end
$$;
rollback;
select 'PHOTO_ACL_PRIVACY_AND_WRITE_GATE_OK' as result;
