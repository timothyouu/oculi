-- Phase 1 of the private-photo rollout. This migration is deliberately
-- additive so it can land before the dual-read/canonical-write application deploy:
-- old clients keep using image_url/public URLs, while new clients gain a
-- canonical path, signed-read policy, and failure-cleanup permission.

drop policy if exists "Anyone can read photos" on public.photos;
drop policy if exists "Public can read visible photos" on public.photos;

alter table public.photos
  add column if not exists storage_path text,
  add column if not exists legacy_storage_path text;

-- Keep image_url populated through the compatibility phase. Migration 005
-- removes it only after the new application is deployed and paths are fully
-- backfilled.
alter table public.photos
  alter column image_url drop not null;

update public.photos
set storage_path = substring(
      image_url from '/storage/v1/object/(?:public|sign)/oculi-photos/([^?]+)'
    )
where storage_path is null
  and image_url is not null
  and image_url ~ '/storage/v1/object/(public|sign)/oculi-photos/';

-- Crash-safe journal for the one legacy long-cache object. The rewrite
-- helper keeps this value until the old object has actually been deleted;
-- migration 005 refuses to finalize while it is populated, then drops the
-- temporary column.
update public.photos
set legacy_storage_path = storage_path
where id = 'upload-23ca4150-573b-4cf5-a02d-29ba4178a71a'
  and legacy_storage_path is null
  and storage_path is not null
  and storage_path not like 'legacy-moderation/%';

create unique index if not exists photos_storage_path_key
  on public.photos (storage_path)
  where storage_path is not null;

create policy "Public can read visible photos"
  on public.photos
  for select
  to public
  using (
    moderation_status <> 'rejected'
    or owner_id = (select auth.uid())
  );

-- Code deployed between phases can clean up a Storage object if its matching
-- public.photos insert fails. UUID upload paths make this owner delete safe.
drop policy if exists "Owner can delete own demo photo objects" on storage.objects;
create policy "Owner can delete own demo photo objects"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'oculi-photos'
    and owner_id = (select auth.uid())::text
  );

-- createSignedUrl/createSignedUrls require SELECT. Restrict this policy to
-- authenticated object-get operations so it cannot reopen bucket listing.
drop policy if exists "Visible photo objects can be read" on storage.objects;
create policy "Visible photo objects can be read"
  on storage.objects
  for select
  to public
  using (
    bucket_id = 'oculi-photos'
    and storage.allow_any_operation(
      array['object.get_authenticated_info', 'object.get_authenticated']
    )
    and exists (
      select 1
      from public.photos
      where photos.storage_path = storage.objects.name
        and (
          photos.owner_id::text = storage.objects.owner_id
          or (
            photos.id = 'upload-23ca4150-573b-4cf5-a02d-29ba4178a71a'
            and photos.owner_id is null
          )
        )
        and (
          photos.moderation_status <> 'rejected'
          or photos.owner_id = (select auth.uid())
        )
    )
  );

comment on table public.photos is
  'Real user photo uploads. Phase-1 canonical paths; pending/approved public reads; rejected rows owner-only.';
