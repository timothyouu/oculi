// DB-querying integrity check that replaces scripts/verify-db-sync.mts
// (docs/demo-to-product-implementation.md item 10, step 3 -- retiring
// verify-db-sync is a Tim-approved spec change recorded there: its
// data.ts-equality premise no longer holds now that the database is the
// source of truth for live catalog content, not lib/data.ts).
//
// Two modes:
//
//   npx tsx scripts/verify-catalog-integrity.mts
//     Remote mode (default). Fetches every `oculi_demo_catalog_items` row
//     from Supabase via the REST API using NEXT_PUBLIC_SUPABASE_URL and
//     NEXT_PUBLIC_SUPABASE_ANON_KEY from process.env (never read from a
//     file by this script -- pass them in the environment). Requires
//     network + credentials. CI runs it when the matching repository
//     secrets are configured.
//
//   npx tsx scripts/verify-catalog-integrity.mts --local
//     Local mode. Validates the bundled seed in lib/data.ts instead, so CI
//     always gets a credential-free integrity check on every push.
//
// Both modes assert the same two things over every place/photo/user/area
// payload:
//   1. Shape sanity: every payload parses through the matching validator in
//      lib/catalog-validation.ts (a null means a malformed row that would
//      previously have crashed the app downstream).
//   2. Taxonomy invariants (lib/place-taxonomy.ts) over every place: a
//      non-empty sceneTypes subset of SCENE_VALUES, a non-empty bestLight
//      subset of LIGHT_VALUES, and easeOfVisit in {Easy,Moderate,Difficult}.
// Both modes additionally check catalog shape, row/payload id equality,
// per-kind id uniqueness, and cross-kind references. Remote catalog photos
// must be exactly the 110 seed rows: real uploads live only in public.photos,
// where moderation applies, and are never valid catalog extras.
//
// Exits non-zero with a clear message on any violation.

import {
  parseAreaPayload,
  parsePhotoPayload,
  parsePlacePayload,
  parseUserPayload,
} from "../lib/catalog-validation";
import { LIGHT_VALUES, SCENE_VALUES } from "../lib/place-taxonomy";
import type { Area, Photo, Place, User } from "../lib/types";

const EASE_VALUES = ["Easy", "Moderate", "Difficult"] as const;

const EXPECTED_COUNTS = { place: 61, photo: 110, user: 16, area: 21 } as const;

let failed = false;

function fail(message: string): void {
  failed = true;
  console.error(`FAIL: ${message}`);
}

function checkPlaceTaxonomy(place: Place): void {
  if (place.sceneTypes.length === 0) {
    fail(`${place.id}: sceneTypes is empty`);
  }
  for (const value of place.sceneTypes) {
    if (!SCENE_VALUES.includes(value)) {
      fail(`${place.id}: sceneTypes contains "${value}", not in SCENE_VALUES`);
    }
  }
  if (place.bestLight.length === 0) {
    fail(`${place.id}: bestLight is empty`);
  }
  for (const value of place.bestLight) {
    if (!LIGHT_VALUES.includes(value)) {
      fail(`${place.id}: bestLight contains "${value}", not in LIGHT_VALUES`);
    }
  }
  if (!EASE_VALUES.includes(place.easeOfVisit)) {
    fail(`${place.id}: easeOfVisit "${place.easeOfVisit}" is not one of ${EASE_VALUES.join("/")}`);
  }
}

type IntegrityRow = { item_id: string; payload: unknown };

function validateRows<T extends { id: string }>(
  kind: string,
  rows: IntegrityRow[],
  parser: (payload: unknown) => T | null,
): T[] {
  const parsedItems: T[] = [];
  const seenIds = new Set<string>();

  rows.forEach((row) => {
    const parsed = parser(row.payload);
    if (parsed === null) {
      const id = (row.payload as { id?: unknown })?.id ?? row.item_id ?? "<unknown id>";
      fail(`${kind} payload ${JSON.stringify(id)} failed catalog-validation parsing`);
      return;
    }
    if (row.item_id !== parsed.id) {
      fail(`${kind} row item_id ${JSON.stringify(row.item_id)} does not match payload.id ${JSON.stringify(parsed.id)}`);
    }
    if (seenIds.has(parsed.id)) {
      fail(`${kind} payload id ${JSON.stringify(parsed.id)} is duplicated`);
    }
    seenIds.add(parsed.id);
    parsedItems.push(parsed);
  });

  return parsedItems;
}

function checkExpectedCounts(actualCounts: Record<keyof typeof EXPECTED_COUNTS, number>): void {
  for (const kind of Object.keys(EXPECTED_COUNTS) as Array<keyof typeof EXPECTED_COUNTS>) {
    if (actualCounts[kind] !== EXPECTED_COUNTS[kind]) {
      fail(`catalog shape: expected ${EXPECTED_COUNTS[kind]} ${kind} rows, found ${actualCounts[kind]}`);
    }
  }
}

function checkReferences(input: { areas: Area[]; places: Place[]; photos: Photo[]; users: User[] }): void {
  const areaIds = new Set(input.areas.map((area) => area.id));
  const placeIds = new Set(input.places.map((place) => place.id));
  const userIds = new Set(input.users.map((user) => user.id));

  input.places.forEach((place) => {
    if (!areaIds.has(place.areaId)) fail(`${place.id}: areaId ${JSON.stringify(place.areaId)} does not reference an area`);
  });
  input.photos.forEach((photo) => {
    if (!placeIds.has(photo.placeId)) fail(`${photo.id}: placeId ${JSON.stringify(photo.placeId)} does not reference a place`);
    if (!userIds.has(photo.userId)) fail(`${photo.id}: userId ${JSON.stringify(photo.userId)} does not reference a user`);
  });
}

function checkZeroAggregateBaselines(input: { places: Place[]; photos: Photo[]; users: User[] }): void {
  input.places.forEach((place) => {
    if (place.saveCount !== 0) fail(`${place.id}: seed saveCount must be zero, found ${place.saveCount}`);
  });
  input.photos.forEach((photo) => {
    if (photo.likeCount !== 0) fail(`${photo.id}: seed likeCount must be zero, found ${photo.likeCount}`);
  });
  input.users.forEach((user) => {
    if (user.followerCount !== 0) {
      fail(`${user.id}: seed followerCount must be zero, found ${user.followerCount}`);
    }
    if (user.followingCount !== 0) {
      fail(`${user.id}: seed followingCount must be zero, found ${user.followingCount}`);
    }
  });
}

async function runLocal(): Promise<void> {
  const { areas, photos, places, users } = await import("../lib/data");

  checkExpectedCounts({ place: places.length, photo: photos.length, user: users.length, area: areas.length });

  const parsedPlaces = validateRows("place", places.map((payload) => ({ item_id: payload.id, payload })), parsePlacePayload);
  const parsedPhotos = validateRows("photo", photos.map((payload) => ({ item_id: payload.id, payload })), parsePhotoPayload);
  const parsedUsers = validateRows("user", users.map((payload) => ({ item_id: payload.id, payload })), parseUserPayload);
  const parsedAreas = validateRows("area", areas.map((payload) => ({ item_id: payload.id, payload })), parseAreaPayload);

  for (const place of parsedPlaces) {
    checkPlaceTaxonomy(place);
  }
  checkReferences({ areas: parsedAreas, places: parsedPlaces, photos: parsedPhotos, users: parsedUsers });
  checkZeroAggregateBaselines({ places: parsedPlaces, photos: parsedPhotos, users: parsedUsers });

  console.log(
    `Local seed: ${places.length} places, ${photos.length} photos, ${users.length} users, ${areas.length} areas.`,
  );
}

type CatalogKind = "user" | "area" | "place" | "photo";
type CatalogRow = { kind: CatalogKind; item_id: string; payload: unknown };

function isCatalogKind(value: unknown): value is CatalogKind {
  return value === "user" || value === "area" || value === "place" || value === "photo";
}

async function fetchCatalogRows(url: string, anonKey: string): Promise<CatalogRow[]> {
  const endpoint = `${url.replace(/\/$/, "")}/rest/v1/oculi_demo_catalog_items?select=kind,item_id,payload&order=item_id.asc`;
  const response = await fetch(endpoint, {
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${anonKey}`,
    },
  });
  if (!response.ok) {
    throw new Error(`Supabase REST fetch failed: ${response.status} ${response.statusText}`);
  }
  const body = await response.json();
  if (!Array.isArray(body)) throw new Error("Supabase REST catalog response was not an array");
  return body.flatMap((value): CatalogRow[] => {
    if (!value || typeof value !== "object") {
      fail("remote catalog contains a non-object row");
      return [];
    }
    const candidate = value as Record<string, unknown>;
    if (!isCatalogKind(candidate.kind) || typeof candidate.item_id !== "string") {
      fail(`remote catalog row has an invalid kind/item_id: ${JSON.stringify(candidate.item_id)}`);
      return [];
    }
    return [{ kind: candidate.kind, item_id: candidate.item_id, payload: candidate.payload }];
  });
}

async function runRemote(): Promise<void> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    console.error(
      "FAIL: remote mode requires NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY " +
        "in the environment (never read from a file by this script). Use --local for a " +
        "credential-free check of the bundled seed instead.",
    );
    process.exit(1);
  }

  const rows = await fetchCatalogRows(url, anonKey);

  const byKind: Record<CatalogRow["kind"], CatalogRow[]> = { place: [], photo: [], user: [], area: [] };
  for (const row of rows) {
    byKind[row.kind].push(row);
  }

  const actualCounts = {
    place: byKind.place.length,
    photo: byKind.photo.length,
    user: byKind.user.length,
    area: byKind.area.length,
  };
  checkExpectedCounts(actualCounts);
  byKind.photo.forEach((row) => {
    if (row.item_id.startsWith("upload-")) {
      fail(`${row.item_id}: upload rows belong in public.photos, not the shared catalog`);
    }
  });

  const parsedPlaces = validateRows("place", byKind.place, parsePlacePayload);
  const parsedPhotos = validateRows("photo", byKind.photo, parsePhotoPayload);
  const parsedUsers = validateRows("user", byKind.user, parseUserPayload);
  const parsedAreas = validateRows("area", byKind.area, parseAreaPayload);

  parsedPlaces.forEach(checkPlaceTaxonomy);
  checkReferences({ areas: parsedAreas, places: parsedPlaces, photos: parsedPhotos, users: parsedUsers });
  checkZeroAggregateBaselines({ places: parsedPlaces, photos: parsedPhotos, users: parsedUsers });

  console.log(
    `Remote: ${actualCounts.place} places, ${actualCounts.photo} photos, ` +
      `${actualCounts.user} users, ${actualCounts.area} areas.`,
  );
}

const isLocal = process.argv.includes("--local");

(async () => {
  if (isLocal) {
    await runLocal();
  } else {
    await runRemote();
  }

  if (failed) {
    console.error("Catalog integrity check FAILED. See FAIL lines above.");
    process.exit(1);
  }
  console.log(`Catalog integrity check passed (${isLocal ? "local seed" : "remote DB"}).`);
})().catch((error) => {
  console.error("FAIL: verify-catalog-integrity threw:", error);
  process.exit(1);
});
