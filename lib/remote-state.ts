import {
  parseAreaPayload,
  parsePhotoPayload,
  parsePlacePayload,
  parseUserPayload,
} from "./catalog-validation";
import {
  overlayFollowerCounts,
  overlayLikeCounts,
  overlaySaveCounts,
  resolveCatalogKind,
} from "./catalog-hydration";
import { ensurePublicUsers, publicPhotoOwnerId } from "./current-user";
import { areas, currentUserId, photos, places, users } from "./data";
import { isPhotoVisibleToViewer } from "./photo-visibility";
import { createInitialDemoState, normalizeDemoState } from "./storage";
import { getSupabaseBrowserClient } from "./supabase";
import type { Area, DemoState, Photo, Place, User } from "./types";

const STATE_TABLE = "oculi_demo_states";
const CATALOG_TABLE = "oculi_demo_catalog_items";
const PHOTOS_TABLE = "photos";
const PHOTO_BUCKET = "oculi-photos";
const PHOTO_SIGNED_URL_TTL_SECONDS = 300;
export const PHOTO_SIGNED_URL_REFRESH_MS = 4 * 60 * 1000;
const SAVED_PLACES_TABLE = "saved_places";
const LIKED_PHOTOS_TABLE = "liked_photos";
const FOLLOWED_USERS_TABLE = "followed_users";
const VIEWED_PHOTOS_TABLE = "viewed_photos";
const PLACE_SAVE_COUNTS_FN = "place_save_counts";
const USER_FOLLOW_COUNTS_FN = "user_follow_counts";
const PHOTO_LIKE_COUNTS_FN = "photo_like_counts";

type StateRow = {
  user_id: string;
  state: DemoState;
  updated_at?: string;
};

export type DemoCatalog = {
  users: User[];
  areas: Area[];
  places: Place[];
  photos: Photo[];
};

export type RemoteCatalogLoad = {
  catalog: DemoCatalog;
  /** False when any catalog source had to fall back, so a missing DB-only
   * route must not be treated as a definitive 404. */
  authoritative: boolean;
  errorMessage?: string;
};

type CatalogKind = keyof DemoCatalog;

type CatalogRow = {
  kind: "user" | "area" | "place" | "photo";
  item_id: string;
  payload: unknown;
};

type PhotoRow = {
  id: unknown;
  owner_id: unknown;
  place_id: unknown;
  caption: unknown;
  image_url: unknown;
  storage_path?: unknown;
  tags: unknown;
  shot_at_time_of_day: unknown;
  location_label: unknown;
  like_count: unknown;
  created_at: unknown;
  moderation_status: unknown;
};

const PHOTO_ROW_COLUMNS =
  "id,owner_id,place_id,caption,image_url,storage_path,tags,shot_at_time_of_day,location_label,like_count,created_at,moderation_status";
const LEGACY_PHOTO_ROW_COLUMNS =
  "id,owner_id,place_id,caption,image_url,tags,shot_at_time_of_day,location_label,like_count,created_at,moderation_status";
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const PHOTO_EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/gif": "gif",
};

export function photoUploadExtension(mimeType: string, sizeBytes: number): string {
  if (sizeBytes > PHOTO_MAX_BYTES) {
    throw new Error("Photo must be 10 MB or smaller.");
  }
  const extension = PHOTO_EXTENSION_BY_MIME[mimeType.toLowerCase()];
  if (!extension) {
    throw new Error("Choose a JPEG, PNG, WebP, AVIF, HEIC, HEIF, or GIF image.");
  }
  return extension;
}

const parsersByCatalogKind: Record<CatalogKind, (payload: unknown) => unknown> = {
  users: parseUserPayload,
  areas: parseAreaPayload,
  places: parsePlacePayload,
  photos: parsePhotoPayload,
};

/**
 * Maps a `public.photos` row (real, owner-scoped user uploads) to the app's
 * `Photo` shape, then runs it through the same defensive parser used for
 * catalog rows. `owner_id` is a real Supabase auth uid (or null for the one
 * legacy pre-auth row, see 20260710000500_migrate_uploads_to_photos_table.sql)
 * rather than a fictional demo user id. `ensurePublicUsers` adds a
 * privacy-safe placeholder for those owners at catalog hydration so public
 * surfaces can render their photos. The one pre-auth legacy row has no
 * owner_id; its migration records that it belonged to the seed guest, so it
 * remains attributed to that seed persona here.
 */
function photoRowToPhoto(row: PhotoRow): Photo | null {
  const candidate = {
    id: row.id,
    placeId: row.place_id,
    userId: publicPhotoOwnerId(String(row.id ?? ""), row.owner_id, currentUserId),
    imageUrl: row.image_url,
    caption: row.caption ?? "",
    locationLabel: row.location_label ?? "",
    metadataText: undefined,
    shotAtTimeOfDay: row.shot_at_time_of_day ?? undefined,
    tags: row.tags,
    createdAt: row.created_at,
    likeCount: row.like_count,
  };
  return parsePhotoPayload(candidate);
}

/** Extracts the bucket-relative object path from either the legacy public
 * URL or a refreshed signed URL. Non-Supabase/external image URLs return
 * null and remain untouched. */
export function storagePathFromPhotoUrl(imageUrl: unknown): string | null {
  if (typeof imageUrl !== "string") return null;
  try {
    const url = new URL(imageUrl);
    const configuredUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    if (!configuredUrl) return null;
    const configuredOrigin = new URL(configuredUrl).origin;
    if (url.origin !== configuredOrigin) return null;
    const pathname = url.pathname;
    const markers = [
      `/storage/v1/object/public/${PHOTO_BUCKET}/`,
      `/storage/v1/object/sign/${PHOTO_BUCKET}/`,
    ];
    const marker = markers.find((candidate) => pathname.includes(candidate));
    if (!marker) return null;
    const encodedPath = pathname.slice(pathname.indexOf(marker) + marker.length);
    return encodedPath ? decodeURIComponent(encodedPath) : null;
  } catch {
    return null;
  }
}

async function signedPhotoUrlMap(
  supabase: NonNullable<ReturnType<typeof getSupabaseBrowserClient>>,
  rows: PhotoRow[],
): Promise<{ urls: Map<string, string>; errorMessage?: string }> {
  const paths = Array.from(
    new Set(
      rows
        .map((row) =>
          typeof row.storage_path === "string" && row.storage_path
            ? row.storage_path
            : storagePathFromPhotoUrl(row.image_url),
        )
        .filter((path): path is string => Boolean(path)),
    ),
  );
  if (!paths.length) return { urls: new Map() };

  const { data, error } = await supabase.storage
    .from(PHOTO_BUCKET)
    .createSignedUrls(paths, PHOTO_SIGNED_URL_TTL_SECONDS);
  if (error) {
    // Compatibility during rollout: until the private-bucket migration is
    // applied, keep rendering the still-valid legacy public URL.
    console.warn("Unable to refresh signed Oculi photo URLs.", error.message);
    return { urls: new Map(), errorMessage: error.message };
  }

  const signedByPath = new Map<string, string>();
  const itemErrors: string[] = [];
  data?.forEach((item) => {
    if (item.path && item.signedUrl) signedByPath.set(item.path, item.signedUrl);
    else if (item.error) itemErrors.push(item.error);
  });
  return {
    urls: signedByPath,
    errorMessage: itemErrors.length
      ? `Unable to sign ${itemErrors.length} Oculi photo object${itemErrors.length === 1 ? "" : "s"}: ${itemErrors[0]}`
      : undefined,
  };
}

export function isMissingStoragePathColumn(error: { code?: string; message?: string } | null) {
  const message = error?.message ?? "";
  return Boolean(
    error &&
      ((error.code === "42703" && /storage_path/i.test(message)) ||
        (error.code === "PGRST204" &&
          (/could not find the ['\"]storage_path['\"] column/i.test(message) ||
            /schema cache.*storage_path/i.test(message))) ||
        /column ['\"]?storage_path['\"]?.*does not exist/i.test(message)),
  );
}

async function queryVisiblePhotoRows(
  supabase: NonNullable<ReturnType<typeof getSupabaseBrowserClient>>,
  viewerId: string | null,
) {
  const run = (columns: string) => {
    const baseQuery = supabase.from(PHOTOS_TABLE).select(columns);
    return (
      viewerId
        ? baseQuery.or(`moderation_status.neq.rejected,owner_id.eq.${viewerId}`)
        : baseQuery.neq("moderation_status", "rejected")
    ).returns<PhotoRow[]>();
  };

  let result = await run(PHOTO_ROW_COLUMNS);
  // Code-first rollout compatibility: the application can be deployed
  // before migration 20260719000300 adds the canonical storage_path column.
  if (isMissingStoragePathColumn(result.error)) result = await run(LEGACY_PHOTO_ROW_COLUMNS);
  return result;
}

export const seedCatalog: DemoCatalog = {
  users,
  areas,
  places,
  photos,
};

function mergeById<T extends { id: string }>(seedItems: T[], remoteItems: T[]) {
  const merged = new Map(seedItems.map((item) => [item.id, item]));
  remoteItems.forEach((item) => merged.set(item.id, item));
  return Array.from(merged.values());
}

function isCatalogKind(kind: string): kind is CatalogKind {
  return kind === "users" || kind === "areas" || kind === "places" || kind === "photos";
}

function tableKindToCatalogKind(kind: unknown): CatalogKind | null {
  if (kind === "user") return "users";
  if (kind === "area") return "areas";
  if (kind === "place") return "places";
  if (kind === "photo") return "photos";
  return null;
}

export function isRemoteStateEnabled() {
  return Boolean(getSupabaseBrowserClient());
}

// The four relation arrays (saves/follows/likes/photo-views) are no longer
// the source of truth in the uploaded state blob (docs/demo-to-product-audit.md
// item 6) -- they live in their own per-entity tables (see
// 20260710000600_normalize_user_relations.sql) so a toggle is a single row
// insert/delete instead of a whole-state upsert, and so two tabs/devices
// saving different things can't clobber each other's unrelated changes.
// `durableStateForRemote` strips them (plus in-memory-only blob: uploads)
// before every write to `oculi_demo_states`; old rows may still carry stale
// copies of these fields from before this migration, which
// `lib/demo-state.tsx`'s bootstrap reconciles into the new tables once and
// then ignores going forward.
function durableStateForRemote(state: DemoState): DemoState {
  const {
    savedPlaceIds: _savedPlaceIds,
    followedUserIds: _followedUserIds,
    likedPhotoIds: _likedPhotoIds,
    viewedPhotoIds: _viewedPhotoIds,
    ...scalarState
  } = state;

  return {
    ...scalarState,
    savedPlaceIds: [],
    followedUserIds: [],
    likedPhotoIds: [],
    viewedPhotoIds: [],
    // Real uploads are authoritative in public.photos. Persisting their
    // short-lived signed display URLs in the scalar state blob creates stale
    // bearer tokens and a competing source of truth on another device.
    uploadedPhotos: [],
  };
}

export type RemoteDemoStateLoad = {
  state: DemoState;
  /** Distinguishes a real stored row from normalized demo defaults. Scalar
   * merge precedence depends on this: a fresh browser's defaults must not
   * overwrite an existing account profile merely because both sides have no
   * place-view activity. */
  rowExists: boolean;
};

export async function loadRemoteDemoStateWithPresence(
  stateOwnerId: string,
): Promise<RemoteDemoStateLoad> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return { state: createInitialDemoState(), rowExists: false };

  const { data, error } = await supabase
    .from(STATE_TABLE)
    .select("state")
    .eq("user_id", stateOwnerId)
    .maybeSingle<StateRow>();

  if (error) {
    console.warn("Unable to load Oculi state from Supabase.", error.message);
    // Callers must distinguish "no row yet" from "the authoritative row
    // could not be read". Treating both as demo defaults lets the debounce
    // overwrite an existing account with fallback state after a transient
    // read failure.
    throw new Error(`Unable to load Oculi state from Supabase: ${error.message}`);
  }

  return {
    state: normalizeDemoState(data?.state),
    rowExists: Boolean(data),
  };
}

export async function loadRemoteDemoState(stateOwnerId: string): Promise<DemoState> {
  return (await loadRemoteDemoStateWithPresence(stateOwnerId)).state;
}

// --- Per-entity relation tables (docs/demo-to-product-audit.md item 6) ---

export type UserRelations = {
  savedPlaceIds: string[];
  followedUserIds: string[];
  likedPhotoIds: string[];
  viewedPhotoIds: string[];
};

function emptyUserRelations(): UserRelations {
  return { savedPlaceIds: [], followedUserIds: [], likedPhotoIds: [], viewedPhotoIds: [] };
}

function asStringColumn(rows: unknown, column: string): string[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => (row && typeof row === "object" ? (row as Record<string, unknown>)[column] : undefined))
    .filter((value): value is string => typeof value === "string");
}

type RelationQueryResult = { data: unknown; error: { message: string } | null };

/** Runs a relation-table query and never rejects -- a network-level failure
 * (e.g. offline, or a misconfigured Supabase URL) becomes a warned, empty
 * result instead of an unhandled rejection that would otherwise sink the
 * whole `Promise.all` this is called from and silently hang bootstrap. */
async function queryRelationRows(query: PromiseLike<RelationQueryResult>, label: string): Promise<unknown> {
  try {
    const { data, error } = await query;
    if (error) {
      console.warn(`Unable to load ${label} from Supabase.`, error.message);
      return [];
    }
    return data;
  } catch (error) {
    console.warn(`Unable to load ${label} from Supabase.`, error);
    return [];
  }
}

/** Loads a user's saved places / follows / likes / photo-view receipts from
 * their dedicated tables -- the durable source of truth going forward. */
export async function loadRemoteUserRelations(ownerId: string): Promise<UserRelations> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return emptyUserRelations();

  const [savedRows, followedRows, likedRows, viewedRows] = await Promise.all([
    queryRelationRows(supabase.from(SAVED_PLACES_TABLE).select("place_id").eq("user_id", ownerId), "saved places"),
    queryRelationRows(
      supabase.from(FOLLOWED_USERS_TABLE).select("followed_user_id").eq("user_id", ownerId),
      "followed users",
    ),
    queryRelationRows(supabase.from(LIKED_PHOTOS_TABLE).select("photo_id").eq("user_id", ownerId), "liked photos"),
    queryRelationRows(supabase.from(VIEWED_PHOTOS_TABLE).select("photo_id").eq("user_id", ownerId), "viewed photos"),
  ]);

  return {
    savedPlaceIds: asStringColumn(savedRows, "place_id"),
    followedUserIds: asStringColumn(followedRows, "followed_user_id"),
    likedPhotoIds: asStringColumn(likedRows, "photo_id"),
    viewedPhotoIds: asStringColumn(viewedRows, "photo_id"),
  };
}

function asLegacyStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/**
 * One-time migration helper: reads whatever relation arrays are still
 * embedded in a (possibly pre-migration) `oculi_demo_states.state` JSON blob
 * for `stateOwnerId`, defensively, without assuming the `DemoState` type
 * still declares those fields. Used only by `lib/demo-state.tsx`'s bootstrap
 * reconciliation so saves/follows/likes/views recorded before this table
 * split aren't silently dropped.
 */
export async function loadLegacyRelationsFromStateRow(stateOwnerId: string): Promise<UserRelations> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return emptyUserRelations();

  try {
    const { data, error } = await supabase
      .from(STATE_TABLE)
      .select("state")
      .eq("user_id", stateOwnerId)
      .maybeSingle<{ state: Record<string, unknown> | null }>();

    if (error || !data?.state) return emptyUserRelations();

    return {
      savedPlaceIds: asLegacyStringArray(data.state.savedPlaceIds),
      followedUserIds: asLegacyStringArray(data.state.followedUserIds),
      likedPhotoIds: asLegacyStringArray(data.state.likedPhotoIds),
      viewedPhotoIds: asLegacyStringArray(data.state.viewedPhotoIds),
    };
  } catch (error) {
    console.warn("Unable to load legacy Oculi relations from Supabase.", error);
    return emptyUserRelations();
  }
}

/** Adds or removes a single (user, place) row -- one row op per toggle,
 * never a whole-state upsert. */
export async function setSavedPlaceRemote(ownerId: string, placeId: string, saved: boolean) {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return;

  const { error } = saved
    ? await supabase.from(SAVED_PLACES_TABLE).upsert({ user_id: ownerId, place_id: placeId })
    : await supabase.from(SAVED_PLACES_TABLE).delete().eq("user_id", ownerId).eq("place_id", placeId);

  if (error) throw new Error(`Unable to save the place toggle to Supabase: ${error.message}`);
}

/** Adds or removes a single (user, followed user) row. */
export async function setFollowedUserRemote(ownerId: string, followedUserId: string, followed: boolean) {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return;

  const { error } = followed
    ? await supabase.from(FOLLOWED_USERS_TABLE).upsert({ user_id: ownerId, followed_user_id: followedUserId })
    : await supabase.from(FOLLOWED_USERS_TABLE).delete().eq("user_id", ownerId).eq("followed_user_id", followedUserId);

  if (error) throw new Error(`Unable to save the follow toggle to Supabase: ${error.message}`);
}

/** Adds or removes a single (user, photo) row. */
export async function setLikedPhotoRemote(ownerId: string, photoId: string, liked: boolean) {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return;

  const { error } = liked
    ? await supabase.from(LIKED_PHOTOS_TABLE).upsert({ user_id: ownerId, photo_id: photoId })
    : await supabase.from(LIKED_PHOTOS_TABLE).delete().eq("user_id", ownerId).eq("photo_id", photoId);

  if (error) throw new Error(`Unable to save the like toggle to Supabase: ${error.message}`);
}

/** Upserts a (user, photo) view receipt -- `viewed_at` is bumped on repeat
 * views of the same photo instead of appending to an ever-growing array. */
export async function markPhotoViewedRemote(ownerId: string, photoId: string) {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return;

  const { error } = await supabase
    .from(VIEWED_PHOTOS_TABLE)
    .upsert({ user_id: ownerId, photo_id: photoId, viewed_at: new Date().toISOString() });

  if (error) throw new Error(`Unable to record the photo view in Supabase: ${error.message}`);
}

/**
 * Real aggregate save counts (docs/demo-to-product-audit.md item 7) via the
 * `place_save_counts()` SECURITY DEFINER function (see
 * 20260710000700_fix_place_save_counts_security_definer.sql) -- a narrow
 * public aggregate over the owner-scoped `saved_places` table, returning
 * only place_id + count, never who saved what.
 */
type AggregateCountLoad = { counts: Record<string, number>; errorMessage?: string };

export async function loadPlaceSaveCounts(): Promise<AggregateCountLoad> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return { counts: {}, errorMessage: "Supabase is not configured." };

  const { data, error } = await supabase.rpc(PLACE_SAVE_COUNTS_FN);
  if (error) {
    console.warn("Unable to load Oculi place save counts from Supabase.", error.message);
    return { counts: {}, errorMessage: error.message };
  }

  const counts: Record<string, number> = {};
  (data as Array<{ place_id: unknown; save_count: unknown }> | null)?.forEach((row) => {
    if (typeof row.place_id === "string" && typeof row.save_count === "number") {
      counts[row.place_id] = row.save_count;
    }
  });
  return { counts };
}

/**
 * Real aggregate follower counts (docs/demo-to-product-implementation.md
 * item 4) via `user_follow_counts()`, mirroring `loadPlaceSaveCounts`.
 */
export async function loadUserFollowCounts(): Promise<AggregateCountLoad> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return { counts: {}, errorMessage: "Supabase is not configured." };

  const { data, error } = await supabase.rpc(USER_FOLLOW_COUNTS_FN);
  if (error) {
    console.warn("Unable to load Oculi user follow counts from Supabase.", error.message);
    return { counts: {}, errorMessage: error.message };
  }

  const counts: Record<string, number> = {};
  (data as Array<{ user_id: unknown; follow_count: unknown }> | null)?.forEach((row) => {
    if (typeof row.user_id === "string" && typeof row.follow_count === "number") {
      counts[row.user_id] = row.follow_count;
    }
  });
  return { counts };
}

/**
 * Real aggregate like counts (docs/demo-to-product-implementation.md item 4)
 * via `photo_like_counts()`, mirroring `loadPlaceSaveCounts`.
 */
export async function loadPhotoLikeCounts(): Promise<AggregateCountLoad> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return { counts: {}, errorMessage: "Supabase is not configured." };

  const { data, error } = await supabase.rpc(PHOTO_LIKE_COUNTS_FN);
  if (error) {
    console.warn("Unable to load Oculi photo like counts from Supabase.", error.message);
    return { counts: {}, errorMessage: error.message };
  }

  const counts: Record<string, number> = {};
  (data as Array<{ photo_id: unknown; like_count: unknown }> | null)?.forEach((row) => {
    if (typeof row.photo_id === "string" && typeof row.like_count === "number") {
      counts[row.photo_id] = row.like_count;
    }
  });
  return { counts };
}

export async function loadRemoteDemoCatalog(): Promise<RemoteCatalogLoad> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) {
    return {
      catalog: seedCatalog,
      authoritative: false,
      errorMessage: "The remote catalog is not configured.",
    };
  }

  // The moderation filter (docs/demo-to-product-implementation.md item 6)
  // needs to know the current viewer's uid so their own rejected photos can
  // still hydrate for them. `getSession()` reads the already-established
  // session (this always runs after the auth bootstrap effect in
  // lib/demo-state.tsx has resolved it) rather than creating a new one.
  const { data: sessionData } = await supabase.auth.getSession();
  const viewerId = sessionData?.session?.user.id ?? null;

  const [catalogResult, photosResult, saveCounts, followCounts, likeCounts] = await Promise.all([
    supabase
      .from(CATALOG_TABLE)
      .select("kind,item_id,payload")
      .order("item_id", { ascending: true })
      .returns<CatalogRow[]>(),
    queryVisiblePhotoRows(supabase, viewerId),
    loadPlaceSaveCounts(),
    loadUserFollowCounts(),
    loadPhotoLikeCounts(),
  ]);

  if (catalogResult.error) {
    console.warn("Unable to load Oculi catalog from Supabase.", catalogResult.error.message);
  }

  const remoteUsers: User[] = [];
  const remoteAreas: Area[] = [];
  const remotePlaces: Place[] = [];
  const remoteCatalogPhotos: Photo[] = [];

  const remoteByKind: Record<CatalogKind, unknown[]> = {
    users: remoteUsers,
    areas: remoteAreas,
    places: remotePlaces,
    photos: remoteCatalogPhotos,
  };

  // Defensive hydration (docs/demo-to-product-audit.md item 3): a single
  // malformed row (e.g. a hand-inserted test row missing required fields)
  // must never propagate into app state and crash a downstream `.some()`/
  // `.map()` call the way it did before. Each row is parsed through the
  // matching validator in lib/catalog-validation.ts; anything that fails is
  // skipped with a console.warn instead of pushed into the catalog.
  catalogResult.data?.forEach((row) => {
    const catalogKind = tableKindToCatalogKind(row.kind);
    if (!catalogKind || !isCatalogKind(catalogKind)) {
      console.warn(`Skipping Oculi catalog row with unknown kind=${String(row.kind)}.`);
      return;
    }
    const parsed = parsersByCatalogKind[catalogKind](row.payload);
    if (!parsed) {
      console.warn(
        `Skipping malformed Oculi catalog row (kind=${row.kind}, item_id=${row.item_id}).`,
      );
      return;
    }
    if ((parsed as { id: string }).id !== row.item_id) {
      console.warn(
        `Skipping Oculi catalog row whose item_id (${row.item_id}) does not match payload.id (${(parsed as { id: string }).id}).`,
      );
      return;
    }
    remoteByKind[catalogKind].push(parsed);
  });

  const remoteUploadPhotos: Photo[] = [];
  let signedPhotoError: string | undefined;

  if (photosResult.error) {
    console.warn("Unable to load Oculi photos from Supabase.", photosResult.error.message);
  } else {
    const photoRows = photosResult.data ?? [];
    const signedUrls = await signedPhotoUrlMap(supabase, photoRows);
    signedPhotoError = signedUrls.errorMessage;
    photoRows.forEach((row) => {
      if (!isPhotoVisibleToViewer({ moderationStatus: row.moderation_status as string | null, ownerId: row.owner_id as string | null }, viewerId)) {
        return;
      }
      const storagePath =
        typeof row.storage_path === "string" && row.storage_path
          ? row.storage_path
          : storagePathFromPhotoUrl(row.image_url);
      const parsed = photoRowToPhoto({
        ...row,
        image_url: storagePath ? signedUrls.urls.get(storagePath) ?? row.image_url : row.image_url,
      });
      if (!parsed) {
        console.warn(`Skipping malformed Oculi photo row (id=${String(row.id)}).`);
        return;
      }
      remoteUploadPhotos.push(parsed);
    });
  }

  // Item 10 step 2: the database is now the catalog for each kind, not a
  // peer merged with the bundled seed by id. A kind whose fetch errored, or
  // came back empty when it never legitimately should be (see
  // `resolveCatalogKind`), falls back to the bundled seed as an
  // offline/error cache -- `seedCatalog` is otherwise no longer consulted.
  const catalogUsers = resolveCatalogKind(seedCatalog.users, { items: remoteUsers, error: false });
  const areas = resolveCatalogKind(seedCatalog.areas, { items: remoteAreas, error: false });
  const places = resolveCatalogKind(seedCatalog.places, { items: remotePlaces, error: false });
  const catalogPhotos = resolveCatalogKind(seedCatalog.photos, {
    items: remoteCatalogPhotos,
    error: Boolean(catalogResult.error),
  });

  // Real uploads (public.photos) are always additive on top of whichever
  // seed-photo source won above -- they're a separate table, not a peer
  // catalog row, so they never participate in the seed-vs-remote fallback.
  // The fabricated `starter-upload-*` posts were removed from the seed
  // (fresh visitors start with no posts), so there is nothing to merge in
  // ahead of the real uploads any more.
  const mergedPhotos = mergeById(catalogPhotos, remoteUploadPhotos).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
  const usersWithUploadOwners = ensurePublicUsers(catalogUsers, mergedPhotos);
  const usersWithRealCounts = overlayFollowerCounts(usersWithUploadOwners, followCounts.counts);

  const usedCatalogFallback =
    Boolean(catalogResult.error) ||
    remoteUsers.length === 0 ||
    remoteAreas.length === 0 ||
    remotePlaces.length === 0 ||
    remoteCatalogPhotos.length === 0;
  const aggregateError =
    saveCounts.errorMessage ?? followCounts.errorMessage ?? likeCounts.errorMessage;
  const authoritative =
    !usedCatalogFallback && !photosResult.error && !signedPhotoError && !aggregateError;

  return {
    catalog: {
      users: usersWithRealCounts,
      areas,
      // Real saveCount/likeCount replace (docs/demo-to-product-implementation.md
      // item 4): seed baselines are zeroed, so the displayed number is exactly
      // the real aggregate, defaulting to 0 for anything with no real rows yet.
      places: overlaySaveCounts(places, saveCounts.counts),
      photos: overlayLikeCounts(mergedPhotos, likeCounts.counts),
    },
    authoritative,
    errorMessage: authoritative
      ? undefined
      : catalogResult.error?.message ??
        photosResult.error?.message ??
        signedPhotoError ??
        aggregateError ??
        "The database catalog returned an incomplete result.",
  };
}

export async function saveRemoteDemoState(state: DemoState, stateOwnerId: string) {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return;

  const { error } = await supabase.from(STATE_TABLE).upsert({
    user_id: stateOwnerId,
    state: durableStateForRemote(state),
    updated_at: new Date().toISOString(),
  });

  if (error) {
    console.warn("Unable to save Oculi state to Supabase.", error.message);
    // Re-throw so callers (lib/persistence-status.ts's retry scheduler) can
    // surface the failure to the user instead of it being silently swallowed.
    throw error;
  }
}

/**
 * Persists a user upload to the real `photos` table (docs/demo-to-product-audit.md
 * item 3) -- kept as the same function/seam callers already use
 * (lib/demo-state.tsx `addPhoto`) so nothing upstream had to restructure.
 * `owner_id` is intentionally omitted from the payload so the column's
 * `default auth.uid()` fills it from the caller's own session; the INSERT
 * RLS policy on `public.photos` requires `owner_id = auth.uid()` and
 * `id like 'upload-%'` (see 20260710000400_create_photos_table.sql), which
 * every id from `lib/demo-state.tsx`'s `makeId("upload")` already satisfies.
 */
export async function saveRemoteCatalogPhoto(photo: Photo, storagePath: string) {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return;

  const insertPayload = {
    id: photo.id,
    place_id: photo.placeId,
    caption: photo.caption,
    storage_path: storagePath,
    tags: photo.tags,
    shot_at_time_of_day: photo.shotAtTimeOfDay ?? null,
    location_label: photo.locationLabel,
    created_at: photo.createdAt,
  };
  let { error } = await supabase.from(PHOTOS_TABLE).insert(insertPayload);

  if (isMissingStoragePathColumn(error)) {
    // Code-first rollout compatibility with the still-public legacy schema.
    // Do not persist the five-minute signed URL from `photo.imageUrl`: a
    // photo created during the code-first window would disappear after that
    // token expired. The bucket is still public until migration 005, and
    // migration 003 converts this stable public URL into `storage_path`.
    const { data: legacyPublicUrl } = supabase.storage
      .from(PHOTO_BUCKET)
      .getPublicUrl(storagePath);
    const legacyPayload = {
      id: photo.id,
      place_id: photo.placeId,
      caption: photo.caption,
      image_url: legacyPublicUrl.publicUrl,
      tags: photo.tags,
      shot_at_time_of_day: photo.shotAtTimeOfDay ?? null,
      location_label: photo.locationLabel,
      like_count: 0,
      created_at: photo.createdAt,
    };
    let legacyResult = await supabase.from(PHOTOS_TABLE).upsert(legacyPayload);
    if (legacyResult.error) {
      // A response can be lost after Postgres commits. One idempotent retry
      // resolves the common ambiguous case without creating a second row.
      legacyResult = await supabase.from(PHOTOS_TABLE).upsert(legacyPayload);
    }
    if (!legacyResult.error) return;

    const verification = await supabase
      .from(PHOTOS_TABLE)
      .select("id,image_url")
      .eq("id", photo.id)
      .maybeSingle<{ id: string; image_url: string | null }>();
    if (verification.data?.id === photo.id && verification.data.image_url === legacyPublicUrl.publicUrl) {
      return;
    }
    if (verification.error) {
      throw new AmbiguousPhotoSaveError();
    }
    error = legacyResult.error;
  } else if (error) {
    if (error.code !== "23505") {
      // Retry the same immutable id/path pair once. If the first request
      // committed but its response was lost, this deterministically becomes
      // a duplicate that can be reconciled below.
      const retryResult = await supabase.from(PHOTOS_TABLE).insert(insertPayload);
      error = retryResult.error;
      if (!error) return;
    }

    const existing = await supabase
      .from(PHOTOS_TABLE)
      .select("id,storage_path")
      .eq("id", photo.id)
      .maybeSingle<{ id: string; storage_path: string | null }>();
    if (existing.error) throw new AmbiguousPhotoSaveError();

    if (existing.data?.id === photo.id && existing.data.storage_path === storagePath) {
      // The idempotent retry found the exact row from an earlier committed
      // request. Update only owner-editable metadata and require PostgREST to
      // return that same row; `error: null` with zero rows is not success.
      const retryResult = await supabase
        .from(PHOTOS_TABLE)
        .update({
          place_id: photo.placeId,
          caption: photo.caption,
          tags: photo.tags,
          shot_at_time_of_day: photo.shotAtTimeOfDay ?? null,
          location_label: photo.locationLabel,
        })
        .eq("id", photo.id)
        .select("id,storage_path")
        .maybeSingle<{ id: string; storage_path: string | null }>();
      if (
        !retryResult.error &&
        retryResult.data?.id === photo.id &&
        retryResult.data.storage_path === storagePath
      ) {
        return;
      }
      if (retryResult.error) error = retryResult.error;
    }
  }

  if (error) throw new Error(`Unable to save the Oculi photo to Supabase: ${error.message}`);
}

class AmbiguousPhotoSaveError extends Error {
  readonly preserveUploadedObject = true;

  constructor() {
    super("Oculi couldn't confirm whether this photo finished publishing. Refresh before trying again.");
    this.name = "AmbiguousPhotoSaveError";
  }
}

export function shouldPreserveUploadedPhotoObject(error: unknown): boolean {
  return error instanceof AmbiguousPhotoSaveError && error.preserveUploadedObject;
}

export async function resetRemoteDemoState(stateOwnerId: string) {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return;

  const { error } = await supabase.from(STATE_TABLE).delete().eq("user_id", stateOwnerId);
  if (error) throw new Error(`Unable to reset Oculi state in Supabase: ${error.message}`);

  const relationResults = await Promise.all([
    supabase.from(SAVED_PLACES_TABLE).delete().eq("user_id", stateOwnerId),
    supabase.from(FOLLOWED_USERS_TABLE).delete().eq("user_id", stateOwnerId),
    supabase.from(LIKED_PHOTOS_TABLE).delete().eq("user_id", stateOwnerId),
    supabase.from(VIEWED_PHOTOS_TABLE).delete().eq("user_id", stateOwnerId),
  ]);
  const relationError = relationResults.find((result) => result.error)?.error;
  if (relationError) {
    throw new Error(`Unable to reset Oculi user relations in Supabase: ${relationError.message}`);
  }
}

/**
 * Uploads a photo file to the real owner's Storage path
 * (docs/demo-to-product-implementation.md item 3: retiring `user-guest` as
 * "you"). `ownerId` must be the caller's real, resolved auth uid -- never
 * the fictional `currentUserId` seed persona -- so the object's path matches
 * the owner-scoped read/update RLS
 * policies on `storage.objects` (20260710000300_storage_lockdown_oculi_photos_writes.sql),
 * which key off the object's real `owner_id` (set automatically by Storage
 * from the uploader's session), not this path prefix. The path is still
 * namespaced by owner for readability/organization.
 */
export async function uploadPhotoFile(file: File, photoId: string, ownerId: string) {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) throw new Error("Supabase is not configured for photo uploads.");

  const extension = photoUploadExtension(file.type, file.size);

  const path = `${ownerId}/${photoId}.${extension}`;
  const { error } = await supabase.storage.from(PHOTO_BUCKET).upload(path, file, {
    // Keep CDN cache lifetime within the moderation signed-URL window. Token
    // expiry and CDN cache expiry are independent in Supabase Storage.
    cacheControl: String(PHOTO_SIGNED_URL_TTL_SECONDS),
    contentType: file.type,
    upsert: true,
  });

  if (error) {
    // A transport failure can arrive after Storage accepted the object. The
    // UUID path is unique to this attempt, so a best-effort delete is safe
    // whether the upload committed or not.
    await deleteUploadedPhotoFile(path).catch((cleanupError) => {
      console.warn("Unable to clean up an ambiguous Oculi Storage upload.", cleanupError);
    });
    throw new Error(`Unable to upload the Oculi photo: ${error.message}`);
  }

  const { data, error: signedUrlError } = await supabase.storage
    .from(PHOTO_BUCKET)
    .createSignedUrl(path, PHOTO_SIGNED_URL_TTL_SECONDS);
  if (signedUrlError) {
    await deleteUploadedPhotoFile(path).catch((cleanupError) => {
      console.warn("Unable to clean up an unsigned Oculi Storage upload.", cleanupError);
    });
    throw new Error(`Unable to create an Oculi photo display URL: ${signedUrlError.message}`);
  }
  return { signedUrl: data.signedUrl, storagePath: path };
}

export async function deleteUploadedPhotoFile(storagePath: string) {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return;
  const { error } = await supabase.storage.from(PHOTO_BUCKET).remove([storagePath]);
  if (error) throw new Error(`Unable to clean up the failed Oculi upload: ${error.message}`);
}
