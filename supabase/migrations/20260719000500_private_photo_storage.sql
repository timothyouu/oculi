-- Phase 2 of the private-photo rollout. Apply after migration 003, the
-- dual-read/canonical-write application deploy, and the one-time legacy object rewrite
-- (`npm run rewrite:legacy-photo-cache`). This finalizes canonical paths,
-- server-owned moderation fields, and the private bucket.

-- Catch uploads written by an old application instance during phase 1.
update public.photos
set storage_path = substring(
      image_url from '/storage/v1/object/(?:public|sign)/oculi-photos/([^?]+)'
    )
where storage_path is null
  and image_url is not null
  and image_url ~ '/storage/v1/object/(public|sign)/oculi-photos/';

-- The legacy object was originally uploaded with cacheControl=31536000.
-- Flipping the bucket private does not rewrite object metadata or guarantee
-- immediate eviction from Smart CDN. Refuse to finalize until the Storage API
-- rewrite has moved it to the guarded short-cache namespace.
do $$
declare
  legacy_path text;
  legacy_journal_path text;
  legacy_image_url text;
begin
  select storage_path, legacy_storage_path, image_url
    into legacy_path, legacy_journal_path, legacy_image_url
    from public.photos
   where id = 'upload-23ca4150-573b-4cf5-a02d-29ba4178a71a';

  if found and (
    legacy_path is null
    or legacy_path not like 'legacy-moderation/%'
    or legacy_journal_path is not null
    or legacy_image_url is null
    or legacy_image_url not like '%/storage/v1/object/public/oculi-photos/legacy-moderation/%'
  ) then
    raise exception using
      message = 'Legacy Oculi photo cache metadata has not been rewritten.',
      hint = 'Run npm run rewrite:legacy-photo-cache after migration 003; it must update both paths, delete the journaled old object, and verify Cache-Control <= 300 before migration 005.';
  end if;
end
$$;

alter table public.photos
  drop column if exists legacy_storage_path;

update public.photos
set image_url = null
where storage_path is not null;

-- Any owner-backed row that points outside Oculi Storage predates canonical
-- validation and must not remain publicly distributable as a tracking URL.
update public.photos
set moderation_status = 'rejected'
where owner_id is not null
  and storage_path is null;

create unique index if not exists photos_storage_path_key
  on public.photos (storage_path)
  where storage_path is not null;

alter table public.photos
  drop constraint if exists photos_has_canonical_image_source;
alter table public.photos
  add constraint photos_has_canonical_image_source check (
    storage_path is not null
    or (
      id = 'upload-23ca4150-573b-4cf5-a02d-29ba4178a71a'
      and owner_id is null
      and image_url is not null
    )
  ) not valid;

-- Moderation and aggregate fields are server-owned. The prior table-level
-- grants let an upload owner self-approve a rejected row (or manufacture a
-- like baseline) through the Data API even though the normal UI did not.
revoke insert, update on public.photos from public, anon, authenticated;
grant insert (
  id,
  place_id,
  caption,
  storage_path,
  tags,
  shot_at_time_of_day,
  location_label,
  created_at
) on public.photos to authenticated;
grant update (
  place_id,
  caption,
  tags,
  shot_at_time_of_day,
  location_label
) on public.photos to authenticated;

drop policy if exists "Authenticated can insert own photos" on public.photos;
create policy "Authenticated can insert own photos"
  on public.photos
  for insert
  to authenticated
  with check (
    owner_id = (select auth.uid())
    and id ~ '^upload-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and storage_path like (select auth.uid())::text || '/' || id || '.%'
    and lower(storage.extension(storage_path)) = any (
      array['jpg', 'jpeg', 'png', 'webp', 'avif', 'heic', 'heif', 'gif']
    )
    and moderation_status = 'pending'
    and like_count = 0
  );

update storage.buckets
set public = false,
    file_size_limit = 10485760,
    allowed_mime_types = array[
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/avif',
      'image/heic',
      'image/heif',
      'image/gif'
    ]
where id = 'oculi-photos';

-- Anonymous Supabase sessions use the authenticated role, so constrain
-- writes to the caller's own UID folder and the exact upload filename shape.
drop policy if exists "Authenticated can upload demo photos" on storage.objects;
create policy "Authenticated can upload demo photos"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'oculi-photos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and storage.filename(name) ~ '^upload-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp|avif|heic|heif|gif)$'
  );

drop policy if exists "Owner can update own demo photo objects" on storage.objects;
create policy "Owner can update own demo photo objects"
  on storage.objects
  for update
  to authenticated
  using (
    bucket_id = 'oculi-photos'
    and owner_id = (select auth.uid())::text
  )
  with check (
    bucket_id = 'oculi-photos'
    and owner_id = (select auth.uid())::text
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and storage.filename(name) ~ '^upload-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp|avif|heic|heif|gif)$'
  );

drop policy if exists "Owner can delete own demo photo objects" on storage.objects;
create policy "Owner can delete own demo photo objects"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'oculi-photos'
    and owner_id = (select auth.uid())::text
  );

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
  'Real user photo uploads. Canonical Storage paths and moderation/aggregate fields are server-owned; pending/approved public reads; rejected rows/objects owner-only.';
