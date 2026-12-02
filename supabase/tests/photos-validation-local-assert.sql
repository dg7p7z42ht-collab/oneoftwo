-- SQL and policy regression, only for the isolated restored database. The
-- simulated Storage rows below carry metadata only. Exercise real byte
-- validation and API uploads separately against isolated Storage.
\set ON_ERROR_STOP on
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
set local search_path = '';

do $photo_validation_test$
declare
  users uuid[];
  owner_uuid uuid;
  other_uuid uuid;
  photo_path text := 'photos/' || gen_random_uuid()::text || '.png';
  listing_uuid uuid;
  storage_uuid uuid := gen_random_uuid();
  storage_version text := gen_random_uuid()::text;
  digest text := repeat('a', 64);
  changed bigint;
begin
  if current_user <> 'supabase_admin'
     or inet_server_addr() is not null
     or current_setting('listen_addresses') not in ('', '127.0.0.1')
     or current_setting('oneoftwo.pr9_validation_rehearsal', true) is distinct from 'on'
     or public.oneoftwo_listing_photo_read_mode() <> 'opaque'
     or public.oneoftwo_listing_writes_enabled()
     or (select public from storage.buckets where id = 'listing-images') is distinct from false then
    raise exception 'Photo validation tests require the marked local opaque restore with paused writes.';
  end if;

  select array(select id from auth.users order by id limit 2) into users;
  if cardinality(users) <> 2 then raise exception 'The rehearsal requires two accounts.'; end if;
  owner_uuid := users[1];
  other_uuid := users[2];

  insert into oneoftwo_private.listing_photo_reservations (path, owner_id) values (photo_path, owner_uuid);
  set local role service_role;
  if exists (select 1 from public.oneoftwo_listing_upload_ticket(photo_path, owner_uuid)) then
    raise exception 'A service reservation ticket is available while writes are paused.';
  end if;
  reset role;
  update public.oneoftwo_listing_rollout set writes_enabled = true where singleton;
  if not public.oneoftwo_listing_writes_enabled() then raise exception 'Could not open the transaction-only test gate.'; end if;

  perform set_config('request.jwt.claim.sub', owner_uuid::text, true);
  set local role authenticated;
  begin
    insert into storage.objects (bucket_id, name) values ('listing-images', photo_path);
    raise exception 'A browser uploaded into the final bucket directly.';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.oneoftwo_listing_upload_ticket(photo_path, owner_uuid);
    raise exception 'A browser called the server-only reservation lookup.';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.oneoftwo_complete_listing_upload(photo_path, owner_uuid, storage_uuid, storage_version, digest, 42, 'image/png');
    raise exception 'A browser forged a validation receipt.';
  exception when insufficient_privilege then null;
  end;
  reset role;

  set local role service_role;
  if (select count(*) from public.oneoftwo_listing_upload_ticket(photo_path, owner_uuid) where object_id is null) <> 1
     or exists (select 1 from public.oneoftwo_listing_upload_ticket(photo_path, other_uuid)) then
    raise exception 'Unexpected owner eligibility for the unused reservation.';
  end if;
  reset role;

  insert into storage.objects (bucket_id, name, id, version, metadata) values (
    'listing-images', photo_path, storage_uuid, storage_version,
    jsonb_build_object('size', 42, 'mimetype', 'image/png')
  );
  set local role authenticated;
  if exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = photo_path) then
    raise exception 'The owner can read an unverified object.';
  end if;
  begin
    insert into public.listings (title, category, listing_type, publication_status, user_id, client_request_id, image_path)
    values ('Local blocked photo attachment', 'home', 'available', 'published', owner_uuid, gen_random_uuid(), photo_path);
    raise exception 'An unverified object was attached to a published listing.';
  exception when insufficient_privilege then
    if sqlerrm <> 'Listing photo is unavailable.' then raise; end if;
  end;
  reset role;

  set local role service_role;
  if public.oneoftwo_complete_listing_upload(photo_path, other_uuid, storage_uuid, storage_version, digest, 42, 'image/png')
     or public.oneoftwo_complete_listing_upload(photo_path, owner_uuid, gen_random_uuid(), storage_version, digest, 42, 'image/png')
     or public.oneoftwo_complete_listing_upload(photo_path, owner_uuid, storage_uuid, gen_random_uuid()::text, digest, 42, 'image/png')
     or public.oneoftwo_complete_listing_upload(photo_path, owner_uuid, storage_uuid, storage_version, digest, 43, 'image/png')
     or public.oneoftwo_complete_listing_upload(photo_path, owner_uuid, storage_uuid, storage_version, digest, 42, 'image/jpeg')
     or public.oneoftwo_complete_listing_upload(photo_path, owner_uuid, storage_uuid, storage_version, 'invalid', 42, 'image/png') then
    raise exception 'The completion RPC accepted a mismatched receipt.';
  end if;
  if not public.oneoftwo_complete_listing_upload(photo_path, owner_uuid, storage_uuid, storage_version, digest, 42, 'image/png')
     or not public.oneoftwo_complete_listing_upload(photo_path, owner_uuid, storage_uuid, storage_version, digest, 42, 'image/png')
     or public.oneoftwo_complete_listing_upload(photo_path, owner_uuid, storage_uuid, storage_version, repeat('b', 64), 42, 'image/png') then
    raise exception 'The completion RPC is not idempotent and immutable.';
  end if;
  reset role;

  set local role authenticated;
  if not exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = photo_path) then
    raise exception 'The current verified photo is unreadable for its owner.';
  end if;
  update storage.objects set version = gen_random_uuid()::text where bucket_id = 'listing-images' and name = photo_path;
  get diagnostics changed = row_count;
  if changed <> 0 then raise exception 'The owner overwrote a validated key.'; end if;
  begin
    delete from storage.objects where bucket_id = 'listing-images' and name = photo_path;
    get diagnostics changed = row_count;
    if changed <> 0 then raise exception 'The owner deleted a validated key.'; end if;
  exception when others then
    if sqlerrm <> 'Direct deletion from storage tables is not allowed. Use the Storage API instead.' then raise; end if;
  end;
  insert into public.listings (title, category, listing_type, publication_status, user_id, client_request_id, image_path)
  values ('Local verified image', 'home', 'available', 'draft', owner_uuid, gen_random_uuid(), photo_path)
  returning id into listing_uuid;
  reset role;
  perform set_config('request.jwt.claim.sub', other_uuid::text, true);
  set local role authenticated;
  if exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = photo_path) then
    raise exception 'A different account can read a verified draft photo.';
  end if;
  reset role;

  perform set_config('request.jwt.claim.sub', owner_uuid::text, true);
  set local role authenticated;
  update public.listings set publication_status = 'published' where id = listing_uuid;
  get diagnostics changed = row_count;
  if changed <> 1 then raise exception 'The owner could not publish the verified draft.'; end if;
  reset role;
  set local role service_role;
  if (select count(*) from public.oneoftwo_published_listing_photo_paths(array[listing_uuid]) where image_path = photo_path) <> 1 then
    raise exception 'The authenticated signer cannot resolve an eligible verified photo.';
  end if;
  reset role;

  -- Simulate administrative drift to demonstrate database fail-closed paths
  -- even when the real service never overwrites objects.
  update storage.objects set version = gen_random_uuid()::text where id = storage_uuid;
  set local role service_role;
  if exists (select 1 from public.oneoftwo_published_listing_photo_paths(array[listing_uuid]))
     or exists (select 1 from public.oneoftwo_listing_upload_ticket(photo_path, owner_uuid)) then
    raise exception 'A changed object identity still appears validated.';
  end if;
  reset role;
  set local role authenticated;
  if exists (select 1 from storage.objects where bucket_id = 'listing-images' and name = photo_path) then
    raise exception 'The owner can read a substituted object.';
  end if;
  begin
    update public.listings set title = 'Local unchecked replacement' where id = listing_uuid;
    raise exception 'An existing attachment did not get rechecked.';
  exception when insufficient_privilege then
    if sqlerrm <> 'Listing photo is unavailable.' then raise; end if;
  end;
  reset role;
end
$photo_validation_test$;
rollback;
select 'LOCAL_PHOTO_VALIDATION_SQL_OK';
