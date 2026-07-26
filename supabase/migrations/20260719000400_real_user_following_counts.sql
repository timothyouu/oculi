-- Finish removing fictional social-number baselines. The earlier
-- 20260719000100 migration zeroed followerCount but missed followingCount,
-- leaving values such as 212 and 512 visible from catalog payloads.

update public.oculi_demo_catalog_items
set payload = jsonb_set(payload, '{followingCount}', '0'::jsonb)
where kind = 'user'
  and payload ? 'followingCount'
  and payload->'followingCount' <> '0'::jsonb;

-- Do not expose a global owner-side aggregate here. `followed_users.user_id`
-- is private auth identity data, and many anonymous visitors have no public
-- profile or upload. The current viewer's own following count is calculated
-- from their owner-scoped relation rows in the client. A future public count
-- for other people should join an explicit public-profile/consent table.
