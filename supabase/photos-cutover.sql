-- Run only after the compatible web reader and listing-photo-urls are deployed
-- in the approved environment. Paste the private, verified JSON copy receipts.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
set local time zone 'UTC';
set local oneoftwo.photo_receipts = '';

select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('oneoftwo.photo-migration', 0));
lock table public.oneoftwo_listing_rollout, oneoftwo_private.listing_photo_rollout,
  oneoftwo_private.listing_photo_migration, oneoftwo_private.listing_photo_reservations,
  public.listings in share row exclusive mode;

do $$
declare
  receipts jsonb;
begin
  if not exists (select 1 from public.oneoftwo_listing_rollout where singleton and not writes_enabled)
     or public.oneoftwo_listing_writes_enabled()
     or not exists (select 1 from storage.buckets where id = 'listing-images' and not public)
     or not exists (select 1 from oneoftwo_private.listing_photo_rollout where singleton and read_mode = 'legacy') then
    raise exception 'Cutover requires paused listing writes, a private bucket and legacy read mode.';
  end if;
  if exists (
    select 1 from public.listings l
    full join oneoftwo_private.listing_photo_migration m on m.listing_id = l.id
    where l.id is null or m.listing_id is null
      or m.row_sha256 <> encode(sha256(convert_to(to_jsonb(l)::text, 'UTF8')), 'hex')
  ) then
    raise exception 'Listings no longer match the private backup manifest.';
  end if;
  if nullif(current_setting('oneoftwo.photo_receipts'), '') is null then
    raise exception 'Paste the verified JSON copy receipts before running the cutover.';
  end if;
  receipts := current_setting('oneoftwo.photo_receipts')::jsonb;
  if jsonb_typeof(receipts) <> 'array' then
    raise exception 'Expected a JSON array of copy receipts.';
  end if;
  if exists (
    with planned as (
      select distinct source_path, target_path
      from oneoftwo_private.listing_photo_migration where source_path is not null
    ), receipt as (
      select "sourcePath" as source_path, "targetPath" as target_path, sha256, size, "mimeType" as mime_type
      from jsonb_to_recordset(receipts) as x("sourcePath" text, "targetPath" text, sha256 text, size bigint, "mimeType" text)
    )
    select 1 from planned p full join receipt r using (source_path, target_path)
    left join storage.objects source on source.bucket_id = 'listing-images' and source.name = p.source_path
    left join storage.objects target on target.bucket_id = 'listing-images' and target.name = p.target_path
    where p.source_path is null or r.source_path is null or source.name is null or target.name is null
      or not coalesce(r.sha256 ~ '^[0-9a-f]{64}$' and r.size between 1 and 10485760
        and r.mime_type = case split_part(p.target_path, '.', 2)
          when 'jpg' then 'image/jpeg' when 'png' then 'image/png' when 'webp' then 'image/webp' end, false)
      or (source.metadata->>'size') is distinct from r.size::text
      or (target.metadata->>'size') is distinct from r.size::text
      or (source.metadata->>'mimetype') is distinct from r.mime_type
      or (target.metadata->>'mimetype') is distinct from r.mime_type
  ) or jsonb_array_length(receipts) <> (
    select count(distinct source_path) from oneoftwo_private.listing_photo_migration
  ) then
    raise exception 'Copy receipts, source objects or destination metadata do not match the plan.';
  end if;
end;
$$;

update oneoftwo_private.listing_photo_rollout set read_mode = 'opaque' where singleton;
update public.listings l set image_path = m.target_path, image_url = null
from oneoftwo_private.listing_photo_migration m
where l.id = m.listing_id and (l.image_path is distinct from m.target_path or l.image_url is not null);

-- Reject reintroduction of old URLs or owner-encoded paths even if an admin
-- accidentally skips the attachment trigger in a separate maintenance session.
alter table public.listings add constraint oneoftwo_listings_opaque_photo_only check (
  image_url is null and (image_path is null or
    image_path ~ '^photos/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}[.](jpg|png|webp)$')
);
revoke select (image_path, image_url) on public.listings from public, anon, authenticated;

do $$
declare
  browser_role name;
begin
  if exists (
    select 1 from public.listings l full join oneoftwo_private.listing_photo_migration m on m.listing_id = l.id
    where l.id is null or m.listing_id is null or l.image_path is distinct from m.target_path or l.image_url is not null
      or m.non_photo_sha256 <> encode(sha256(convert_to((to_jsonb(l) - 'image_path' - 'image_url')::text, 'UTF8')), 'hex')
  ) or public.oneoftwo_listing_writes_enabled()
    or public.oneoftwo_listing_photo_read_mode() <> 'opaque'
    or not exists (select 1 from storage.buckets where id = 'listing-images' and not public) then
    raise exception 'Photo cutover verification failed. The transaction was rolled back.';
  end if;
  for browser_role in select unnest(array['anon'::name, 'authenticated'::name]) loop
    if has_column_privilege(browser_role, 'public.listings', 'image_path', 'SELECT')
       or has_column_privilege(browser_role, 'public.listings', 'image_url', 'SELECT')
       or has_column_privilege(browser_role, 'public.listings', 'user_id', 'SELECT')
       or has_table_privilege(browser_role, 'public.listings', 'TRUNCATE') then
      raise exception 'Unexpected effective photo or listing access for %.', browser_role;
    end if;
  end loop;
end;
$$;

notify pgrst, 'reload schema';
commit;
