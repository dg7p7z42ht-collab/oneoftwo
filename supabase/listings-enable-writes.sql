-- Run only after Phase 2 and a read-only check of published photos.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('oneoftwo.photo-migration', 0));
lock table public.oneoftwo_listing_rollout in share row exclusive mode;
do $$
begin
  if not exists (select 1 from storage.buckets where id = 'listing-images' and not public)
    or not exists (select 1 from public.oneoftwo_listing_rollout where singleton and cutover_complete) then
    raise exception 'The private listing bucket or rollout setup is missing.';
  end if;
  if to_regclass('oneoftwo_private.listing_photo_rollout') is not null then
    if to_regclass('oneoftwo_private.listing_photo_validations') is null
       or to_regprocedure('oneoftwo_private.listing_photo_has_verified_object(text,uuid)') is null
       or to_regprocedure('public.oneoftwo_complete_listing_upload(text,uuid,uuid,text,text,bigint,text)') is null then
      raise exception 'Attest existing photos and apply photo validation before reopening listing writes.';
    end if;
    if not exists (select 1 from oneoftwo_private.listing_photo_rollout where singleton and read_mode = 'opaque')
       or exists (
         select 1 from public.listings l where l.image_url is not null or
           (l.image_path is not null and not oneoftwo_private.listing_photo_has_verified_object(l.image_path, l.user_id))
       )
       or not exists (
         select 1 from pg_trigger where tgrelid = 'public.listings'::regclass
           and tgname = 'oneoftwo_listings_verified_photo_check' and tgenabled in ('O', 'A')
       )
       or (
         select count(*) from pg_class where relrowsecurity and oid in (
           'public.listings'::regclass, 'storage.objects'::regclass, 'storage.buckets'::regclass,
           'oneoftwo_private.listing_photo_validations'::regclass
         )
       ) <> 4
       or (
         select count(*) from pg_policies
         where schemaname = 'storage' and tablename = 'objects' and permissive = 'RESTRICTIVE'
           and roles @> array['anon', 'authenticated']::name[]
           and roles <@ array['anon', 'authenticated']::name[]
           and (policyname, cmd) in (
             ('oneoftwo_listing_images_verified_read', 'SELECT'),
             ('oneoftwo_listing_images_server_insert', 'INSERT'),
             ('oneoftwo_listing_images_server_update', 'UPDATE'),
             ('oneoftwo_listing_images_server_delete', 'DELETE')
           )
       ) <> 4 then
      raise exception 'Photo validation, private object identities or Storage guards are not ready.';
    end if;
  end if;
end
$$;
update public.oneoftwo_listing_rollout set writes_enabled = true where singleton;
commit;
