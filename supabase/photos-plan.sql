-- Run after photos-prepare.sql in the approved target, with listing writes paused.
-- Replace the empty string with the exact canonical Project URL shown in the Dashboard.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
set local time zone 'UTC';
set local oneoftwo.photo_project_url = '';

select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('oneoftwo.photo-migration', 0));
lock table public.oneoftwo_listing_rollout, oneoftwo_private.listing_photo_rollout, public.listings in share mode;

create table if not exists oneoftwo_private.listing_photo_migration (
  listing_id uuid primary key,
  owner_id uuid not null,
  source_path text,
  target_path text,
  original_path text,
  original_url text,
  row_sha256 text not null,
  non_photo_sha256 text not null,
  check ((source_path is null) = (target_path is null))
);
alter table oneoftwo_private.listing_photo_migration enable row level security;
revoke all on oneoftwo_private.listing_photo_migration from public, anon, authenticated;

do $$
declare
  project_url text := current_setting('oneoftwo.photo_project_url');
  old_prefix text;
  render_prefix text;
  uuid_re constant text := '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}';
  legacy_path_re text := '^' || uuid_re || '/' || uuid_re || '[.](jpg|png|webp)$';
  opaque_path_re text := '^photos/' || uuid_re || '[.](jpg|png|webp)$';
begin
  if project_url !~ '^https://[a-z0-9]{20}[.]supabase[.]co$' then
    raise exception 'Set the exact canonical Supabase Project URL before running this script.';
  end if;
  if not exists (select 1 from public.oneoftwo_listing_rollout where singleton and not writes_enabled)
     or public.oneoftwo_listing_writes_enabled()
     or not exists (select 1 from storage.buckets where id = 'listing-images' and not public)
     or not exists (select 1 from oneoftwo_private.listing_photo_rollout where singleton and read_mode = 'legacy') then
    raise exception 'Photo planning requires a private bucket, legacy read mode and explicitly paused listing writes.';
  end if;
  old_prefix := project_url || '/storage/v1/object/public/listing-images/';
  render_prefix := project_url || '/storage/v1/render/image/public/listing-images/';

  -- Reuse the same keys on a retry. Never regenerate a plan that may already have copies.
  if not exists (select 1 from oneoftwo_private.listing_photo_migration) then
    with source_rows as materialized (
      select l.id, l.user_id, l.image_path, l.image_url,
        coalesce(l.image_path, case
          when left(l.image_url, length(old_prefix)) = old_prefix then substr(l.image_url, length(old_prefix) + 1)
          when left(l.image_url, length(render_prefix)) = render_prefix then substr(l.image_url, length(render_prefix) + 1)
        end) as source_path,
        encode(sha256(convert_to(to_jsonb(l)::text, 'UTF8')), 'hex') as row_sha256,
        encode(sha256(convert_to((to_jsonb(l) - 'image_path' - 'image_url')::text, 'UTF8')), 'hex') as non_photo_sha256
      from public.listings l
    ), objects_to_copy as materialized (
      select distinct s.source_path from source_rows s where s.source_path is not null
    ), new_keys as materialized (
      select o.source_path, case when o.source_path ~ opaque_path_re then o.source_path
        else 'photos/' || gen_random_uuid()::text || '.' || split_part(o.source_path, '.', 2)
        end as target_path
      from objects_to_copy o
    )
    insert into oneoftwo_private.listing_photo_migration
      (listing_id, owner_id, source_path, target_path, original_path, original_url, row_sha256, non_photo_sha256)
    select s.id, s.user_id, s.source_path, k.target_path, s.image_path, s.image_url, s.row_sha256, s.non_photo_sha256
    from source_rows s left join new_keys k on k.source_path = s.source_path;
  end if;

  if exists (
    select 1 from public.listings l
    full join oneoftwo_private.listing_photo_migration m on m.listing_id = l.id
    where l.id is null or m.listing_id is null
      or m.row_sha256 <> encode(sha256(convert_to(to_jsonb(l)::text, 'UTF8')), 'hex')
  ) then
    raise exception 'Listings changed since the migration plan was saved. Stop and review the existing plan.';
  end if;

  if exists (
    select 1 from oneoftwo_private.listing_photo_migration m
    where not exists (select 1 from auth.users u where u.id = m.owner_id)
      or (m.original_url is not null and (m.source_path is null or m.original_url not in (
        old_prefix || m.source_path, render_prefix || m.source_path
      )))
      or (m.source_path is not null and (
        not (
          (m.source_path ~ legacy_path_re and split_part(m.source_path, '/', 1) = m.owner_id::text)
          or (m.source_path ~ opaque_path_re and exists (
            select 1 from oneoftwo_private.listing_photo_reservations r
            where r.path = m.source_path and r.owner_id = m.owner_id
          ))
        )
        or m.target_path !~ opaque_path_re
        or not exists (select 1 from storage.objects o where o.bucket_id = 'listing-images' and o.name = m.source_path)
      ))
  ) then
    raise exception 'Unexpected photo URL, owner, path or missing Storage object. No plan was applied.';
  end if;

  insert into oneoftwo_private.listing_photo_reservations(path, owner_id)
  select distinct m.target_path, m.owner_id
  from oneoftwo_private.listing_photo_migration m where m.target_path is not null
  on conflict (path) do nothing;

  if exists (
    select 1 from oneoftwo_private.listing_photo_migration m
    where m.target_path is not null and not exists (
      select 1 from oneoftwo_private.listing_photo_reservations r
      where r.path = m.target_path and r.owner_id = m.owner_id
    )
  ) or exists (
    select target_path from oneoftwo_private.listing_photo_migration where target_path is not null
    group by target_path having count(distinct source_path) > 1
  ) then
    raise exception 'Conflicting target photo reservations. No plan was applied.';
  end if;
end;
$$;

-- Private operator manifest. Save only to restricted local storage.
select coalesce(jsonb_agg(jsonb_build_object('sourcePath', source_path, 'targetPath', target_path)
  order by source_path), '[]'::jsonb) as copy_manifest
from (
  select distinct source_path, target_path
  from oneoftwo_private.listing_photo_migration where source_path is not null
) objects_to_copy;

commit;
