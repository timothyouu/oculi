"use client";

import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ensureAuthSession,
  sessionToAuthUser,
  signInWithGoogleUpgrade,
  signOutToFreshAnonymousSession,
  type AuthUser,
  type FreshAnonymousSessionResult,
  type GoogleUpgradeResult,
} from "./auth-session";
import {
  adjustPhotoLikeCount,
  adjustPlaceSaveCount,
  adjustUserFollowerCount,
  mergeVisiblePhotos,
} from "./catalog-hydration";
import { buildCurrentUser, buildVisibleUsers } from "./current-user";
import { currentUserId } from "./data";
import { createRetryScheduler, type PersistenceStatus, type RetryScheduler } from "./persistence-status";
import {
  applyBootstrapState,
  buildBootstrapRelations,
  mergeBootstrapStates,
  preserveTouchedRelations,
  relationsFromState,
  type DemoStateKey,
} from "./bootstrap-merge";
import { relationsToMigrateUp } from "./relation-defaults";
import {
  deleteUploadedPhotoFile,
  isRemoteStateEnabled,
  loadLegacyRelationsFromStateRow,
  loadRemoteDemoCatalog,
  loadRemoteDemoState,
  loadRemoteDemoStateWithPresence,
  loadRemoteUserRelations,
  markPhotoViewedRemote,
  resetRemoteDemoState,
  saveRemoteCatalogPhoto,
  saveRemoteDemoState,
  seedCatalog,
  shouldPreserveUploadedPhotoObject,
  setFollowedUserRemote,
  setLikedPhotoRemote,
  setSavedPlaceRemote,
  uploadPhotoFile,
  PHOTO_SIGNED_URL_REFRESH_MS,
  type RemoteCatalogLoad,
  type UserRelations,
} from "./remote-state";
import { sortTopPlaces } from "./scoring";
import {
  createInitialDemoState,
  getDemoVisitorId,
  loadLocalDemoState,
  resetLocalDemoState,
  saveLocalDemoState,
} from "./storage";
import {
  selectSavedPlaceIdsForCoordinatorReplay,
  selectSavedPlaceIdsToMigrate,
} from "./state-merge";
import type { AddPhotoInput, Area, DemoState, EditableProfile, Photo, Place, User } from "./types";

type DemoContextValue = {
  state: DemoState;
  users: User[];
  areas: Area[];
  places: Place[];
  topPlaces: Place[];
  photos: Photo[];
  currentUser: User;
  currentUserId: string;
  savedPlaceIds: string[];
  itineraryPlaceIds: string[];
  followedUserIds: string[];
  likedPhotoIds: string[];
  isRemoteBacked: boolean;
  hasLoadedRemoteState: boolean;
  hasLoadedRemoteCatalog: boolean;
  catalogLoadError: string | null;
  accountTransitionError: string | null;
  persistenceStatus: PersistenceStatus | null;
  retryPersistence: () => void;
  /** The real Supabase auth identity backing state persistence (owner id of
   * the `oculi_demo_states` row). Null when Supabase isn't configured or
   * auth bootstrap hasn't finished/failed. */
  authUser: AuthUser | null;
  signInWithGoogle: () => Promise<GoogleUpgradeResult>;
  signOutOfAccount: () => Promise<
    | { ok: true; authUser: AuthUser }
    | { ok: false; signedOut: boolean; error: string }
  >;
  recordPhotoView: (photo: Photo, discoveryActiveIndex?: number) => void;
  recordPlaceView: (placeId: string, discoveryActiveIndex?: number) => void;
  toggleSavedPlace: (placeId: string) => void;
  addToItinerary: (placeId: string) => void;
  removeFromItinerary: (placeId: string) => void;
  reorderItinerary: (placeId: string, nextIndex: number) => void;
  toggleFollowUser: (userId: string) => void;
  togglePhotoLike: (photoId: string) => void;
  updateProfile: (profile: EditableProfile) => void;
  addPhoto: (input: AddPhotoInput) => Promise<Photo>;
  resetDemoState: () => Promise<void>;
};

const DemoStateContext = createContext<DemoContextValue | null>(null);

function toggleId(ids: string[], id: string) {
  return ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id];
}

function makeId(prefix: string) {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}-${crypto.randomUUID()}`;
  }

  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function emptyRelations(): UserRelations {
  return { savedPlaceIds: [], followedUserIds: [], likedPhotoIds: [], viewedPhotoIds: [] };
}

type RelationSets = { [K in keyof UserRelations]: Set<string> };
type ExplicitRelationSets = Pick<RelationSets, "savedPlaceIds" | "followedUserIds" | "likedPhotoIds">;

function relationSets(relations: UserRelations = emptyRelations()): RelationSets {
  return {
    savedPlaceIds: new Set(relations.savedPlaceIds),
    followedUserIds: new Set(relations.followedUserIds),
    likedPhotoIds: new Set(relations.likedPhotoIds),
    viewedPhotoIds: new Set(relations.viewedPhotoIds),
  };
}

function explicitRelationSets(): ExplicitRelationSets {
  return {
    savedPlaceIds: new Set(),
    followedUserIds: new Set(),
    likedPhotoIds: new Set(),
  };
}

function applyExplicitRelationIntent(
  counted: RelationSets,
  current: DemoState,
  explicit: ExplicitRelationSets,
) {
  (Object.keys(explicit) as Array<keyof ExplicitRelationSets>).forEach((key) => {
    const selectedIds = new Set(current[key]);
    explicit[key].forEach((id) => {
      if (selectedIds.has(id)) counted[key].add(id);
      else counted[key].delete(id);
    });
  });
}

function applyDurableExplicitTruth(
  merged: UserRelations,
  durable: UserRelations,
  explicit: ExplicitRelationSets,
): UserRelations {
  const next: UserRelations = {
    savedPlaceIds: [...merged.savedPlaceIds],
    followedUserIds: [...merged.followedUserIds],
    likedPhotoIds: [...merged.likedPhotoIds],
    viewedPhotoIds: [...merged.viewedPhotoIds],
  };

  (Object.keys(explicit) as Array<keyof ExplicitRelationSets>).forEach((key) => {
    const nextIds = new Set(next[key]);
    const durableIds = new Set(durable[key]);
    explicit[key].forEach((id) => {
      if (durableIds.has(id)) nextIds.add(id);
      else nextIds.delete(id);
    });
    next[key] = Array.from(nextIds);
  });
  return next;
}

function durableSavedPlaceProofIds(...sources: ReadonlyArray<readonly string[]>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  sources.forEach((ids) => {
    ids.forEach((id) => {
      if (seen.has(id)) return;
      seen.add(id);
      result.push(id);
    });
  });
  return result;
}

function recordPlaceViewInState(
  state: DemoState,
  placeId: string,
  discoveryActiveIndex?: number,
): DemoState {
  const viewedAt = new Date().toISOString();
  const existingView = state.placeViews.find((view) => view.placeId === placeId);
  const placeViews = existingView
    ? state.placeViews.map((view) =>
        view.placeId === placeId
          ? { ...view, viewedAt, viewCount: view.viewCount + 1 }
          : view,
      )
    : [...state.placeViews, { placeId, viewedAt, viewCount: 1 }];

  return {
    ...state,
    viewedPlaceIds: state.viewedPlaceIds.includes(placeId)
      ? state.viewedPlaceIds
      : [...state.viewedPlaceIds, placeId],
    placeViews,
    lastViewedPlaceId: placeId,
    lastDiscoveryPlaceId: discoveryActiveIndex === undefined ? state.lastDiscoveryPlaceId : placeId,
    discoveryActiveIndex: discoveryActiveIndex === undefined ? state.discoveryActiveIndex : discoveryActiveIndex,
  };
}

// --- Relation reconciliation helpers (docs/demo-to-product-audit.md item 6) ---
//
// Saves/follows/likes/photo-views moved out of the whole-state blob into
// their own per-entity tables (20260710000600_normalize_user_relations.sql)
// so a toggle is a single row insert/delete instead of a whole-state upsert,
// and two tabs/devices touching different relations can't clobber each
// other. `DemoState` still carries these four arrays (nothing downstream
// had to change how it reads them), but on bootstrap they're reconciled from
// every place they might still live -- local storage, either identity's
// legacy state-blob copy from before this migration, and either identity's
// new per-entity table rows -- unioned together so nothing already
// saved/followed/liked/viewed is lost.

type RelationWriteCoordinator = {
  pending: Map<string, Promise<RelationWriteResult>>;
  version: number;
};

type RelationWriteResult = "success" | "skipped" | "failed";

function waitForRetry(delayMs: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

function enqueueRelationWrite(
  coordinator: RelationWriteCoordinator,
  key: string,
  write: () => Promise<boolean | void>,
): Promise<RelationWriteResult> {
  coordinator.version += 1;
  const previous = coordinator.pending.get(key) ?? Promise.resolve<RelationWriteResult>("success");
  const next = previous.then(async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const wrote = await write();
        return wrote === false ? "skipped" : "success";
      } catch (error) {
        lastError = error;
        if (attempt < 2) await waitForRetry(attempt === 0 ? 150 : 400);
      }
    }
    console.warn("Unable to persist an Oculi relation change after retries.", lastError);
    return "failed";
  });

  coordinator.pending.set(key, next);
  void next.then(() => {
    if (coordinator.pending.get(key) === next) coordinator.pending.delete(key);
  });
  return next;
}

async function drainRelationWrites(coordinator: RelationWriteCoordinator): Promise<void> {
  while (coordinator.pending.size > 0) {
    await Promise.all(Array.from(coordinator.pending.values()));
  }
}

async function loadRelationsAfterRelationWrites(
  ownerId: string,
  coordinator: RelationWriteCoordinator,
): Promise<UserRelations> {
  while (true) {
    await drainRelationWrites(coordinator);
    const versionAtStart = coordinator.version;
    const relations = await loadRemoteUserRelations(ownerId);
    if (versionAtStart === coordinator.version) return relations;
  }
}

/** Loads aggregate counts only after queued relation writes have settled.
 * If an interaction lands while the catalog request is in flight, retry so
 * the response cannot overwrite the newer optimistic count with stale data. */
async function loadCatalogAfterRelationWrites(coordinator: RelationWriteCoordinator) {
  while (true) {
    await drainRelationWrites(coordinator);
    const versionAtStart = coordinator.version;
    const remoteCatalog = await loadRemoteDemoCatalog();
    if (versionAtStart === coordinator.version) return remoteCatalog;
  }
}

function fallbackCatalogLoad(error?: unknown): RemoteCatalogLoad {
  return {
    catalog: seedCatalog,
    authoritative: false,
    errorMessage: error instanceof Error ? error.message : "Unable to load the database catalog.",
  };
}

/** Migrate-up: makes sure every reconciled relation id is durably present in
 * the owner's per-entity tables. Writes share the same per-entity queue as
 * live toggles, so a later user action always wins over bootstrap migration. */
function reconcileOwnedRelations(
  ownerId: string,
  merged: UserRelations,
  existing: UserRelations,
  coordinator: RelationWriteCoordinator,
  otherDurableSavedPlaceIds: string[] = [],
): Promise<void> {
  const writes = [
    ...selectSavedPlaceIdsToMigrate(
      merged.savedPlaceIds,
      existing.savedPlaceIds,
      otherDurableSavedPlaceIds,
    )
      .map((placeId) =>
        enqueueRelationWrite(coordinator, `saved:${placeId}`, () =>
          setSavedPlaceRemote(ownerId, placeId, true),
        ),
      ),
    ...merged.followedUserIds
      .filter((id) => !existing.followedUserIds.includes(id))
      .map((userId) =>
        enqueueRelationWrite(coordinator, `followed:${userId}`, () =>
          setFollowedUserRemote(ownerId, userId, true),
        ),
      ),
    ...merged.likedPhotoIds
      .filter((id) => !existing.likedPhotoIds.includes(id))
      .map((photoId) =>
        enqueueRelationWrite(coordinator, `liked:${photoId}`, () =>
          setLikedPhotoRemote(ownerId, photoId, true),
        ),
      ),
    ...merged.viewedPhotoIds
      .filter((id) => !existing.viewedPhotoIds.includes(id))
      .map((photoId) =>
        enqueueRelationWrite(coordinator, `viewed:${photoId}`, () =>
          markPhotoViewedRemote(ownerId, photoId),
        ),
      ),
  ];

  return Promise.all(writes).then(() => undefined);
}

function replayExplicitRelations(
  ownerId: string,
  current: DemoState,
  explicit: ExplicitRelationSets,
  coordinator: RelationWriteCoordinator,
  existingSavedPlaceIds: string[] = [],
  otherDurableSavedPlaceIds: string[] = [],
): Promise<void> {
  const writes: Array<Promise<RelationWriteResult>> = [];
  selectSavedPlaceIdsForCoordinatorReplay(
    current.savedPlaceIds,
    explicit.savedPlaceIds,
    existingSavedPlaceIds,
    otherDurableSavedPlaceIds,
  ).forEach(({ placeId, selected }) => {
    writes.push(
      enqueueRelationWrite(coordinator, `saved:${placeId}`, () =>
        setSavedPlaceRemote(ownerId, placeId, selected),
      ),
    );
  });
  explicit.followedUserIds.forEach((userId) => {
    const selected = current.followedUserIds.includes(userId);
    writes.push(
      enqueueRelationWrite(coordinator, `followed:${userId}`, () =>
        setFollowedUserRemote(ownerId, userId, selected),
      ),
    );
  });
  explicit.likedPhotoIds.forEach((photoId) => {
    const selected = current.likedPhotoIds.includes(photoId);
    writes.push(
      enqueueRelationWrite(coordinator, `liked:${photoId}`, () =>
        setLikedPhotoRemote(ownerId, photoId, selected),
      ),
    );
  });
  return Promise.all(writes).then(() => undefined);
}

type PersistPayload = { state: DemoState; ownerId: string };

export function DemoStateProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<DemoState>(() => createInitialDemoState());
  // `seedCatalog` (the bundled lib/data.ts snapshot) is only ever the
  // *first-paint/offline* cache now (docs/demo-to-product-implementation.md
  // item 10 step 2) -- the database is the authoritative catalog.
  // `loadRemoteDemoCatalog` below replaces this with DB-authoritative rows
  // per kind as soon as it resolves, falling back to this same seed per
  // kind only on a fetch error or a suspiciously-empty successful result.
  // This is not a loading state (no spinner/skeleton) -- Tim's call is to
  // keep instant first paint using the bundled seed rather than block on
  // the network, per docs/demo-to-product-implementation.md item 10 step 2.
  const [catalog, setCatalog] = useState(seedCatalog);
  const [hasLoadedRemoteState, setHasLoadedRemoteState] = useState(false);
  const [hasLoadedRemoteCatalog, setHasLoadedRemoteCatalog] = useState(false);
  const [catalogLoadError, setCatalogLoadError] = useState<string | null>(null);
  const [accountTransitionError, setAccountTransitionError] = useState<string | null>(null);
  const [stateOwnerId, setStateOwnerId] = useState(currentUserId);
  const [persistenceStatus, setPersistenceStatus] = useState<PersistenceStatus | null>(null);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);

  // A single retry/backoff scheduler instance for the whole-state Supabase
  // write, created once and reused across renders. It surfaces status
  // ("saving"/"saved"/"retrying"/"failed") instead of the old silent
  // console.warn-and-drop behavior (docs/demo-to-product-audit.md item 5).
  const schedulerRef = useRef<RetryScheduler<PersistPayload> | null>(null);
  if (schedulerRef.current === null) {
    schedulerRef.current = createRetryScheduler<PersistPayload>({
      write: ({ state: payloadState, ownerId }) => saveRemoteDemoState(payloadState, ownerId),
      onStatusChange: setPersistenceStatus,
    });
  }

  useEffect(() => {
    const scheduler = schedulerRef.current;
    return () => scheduler?.dispose();
  }, []);

  const stateRef = useRef(state);
  const hasLoadedLocalStateRef = useRef(false);

  // Every DemoState key the visitor has explicitly changed since mount. A
  // late bootstrap must preserve profile edits, uploads and activity just as
  // carefully as relation toggles (see lib/bootstrap-merge.ts).
  const userTouchedStateRef = useRef<Set<DemoStateKey>>(new Set());
  const relationWritesRef = useRef<RelationWriteCoordinator>({ pending: new Map(), version: 0 });
  const countedRelationsRef = useRef<RelationSets>(relationSets());
  const confirmedRelationsRef = useRef<RelationSets>(relationSets());
  const hasResolvedCountedRelationsRef = useRef(false);
  const explicitRelationIdsRef = useRef<ExplicitRelationSets>(explicitRelationSets());
  const relationIntentVersionsRef = useRef<Map<string, number>>(new Map());
  const identityGenerationRef = useRef(0);
  const isChangingIdentityRef = useRef(false);
  const recoveringOwnerIdRef = useRef<string | null>(null);
  const canPersistRemoteStateRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const identityGeneration = identityGenerationRef.current;
    const isStale = () => cancelled || identityGeneration !== identityGenerationRef.current;

    if (!isRemoteStateEnabled()) {
      // Graceful degradation: no Supabase config at all, keep the original
      // client-generated visitor id + localStorage-only flow untouched.
      setStateOwnerId(getDemoVisitorId());
      const localState = loadLocalDemoState();
      hasLoadedLocalStateRef.current = true;
      stateRef.current = localState;
      setState(localState);
      setCatalog(seedCatalog);
      setCatalogLoadError(null);
      canPersistRemoteStateRef.current = false;
      countedRelationsRef.current = relationSets();
      confirmedRelationsRef.current = relationSets();
      hasResolvedCountedRelationsRef.current = true;
      setHasLoadedRemoteState(true);
      setHasLoadedRemoteCatalog(true);
      return;
    }

    (async () => {
      // Anonymous-first bootstrap: every visitor gets a real Supabase auth
      // session (anonymous if they haven't signed in), no login wall.
      const session = await ensureAuthSession();
      if (isStale()) return;

      if (!session) {
        // Without an authenticated session the owner-scoped state/relation
        // tables cannot be read under RLS. Keep the browser's local state
        // intact instead of converting those expected RLS failures into demo
        // defaults and overwriting real local edits.
        const visitorId = getDemoVisitorId();
        const localState = loadLocalDemoState();
        hasLoadedLocalStateRef.current = true;
        setStateOwnerId(visitorId);
        setAuthUser(null);
        canPersistRemoteStateRef.current = false;
        countedRelationsRef.current = relationSets();
        confirmedRelationsRef.current = relationSets();
        hasResolvedCountedRelationsRef.current = false;
        const next = applyBootstrapState(
          stateRef.current,
          localState,
          relationsFromState(localState),
          userTouchedStateRef.current,
        );
        stateRef.current = next;
        setState(next);
        setHasLoadedRemoteState(true);
      } else {
        const ownerId = session.user.id;
        setStateOwnerId(ownerId);
        setAuthUser(sessionToAuthUser(session));

        // Migrate any prior identity's state into the new auth-keyed row:
        // the browser's localStorage blob, and/or a remote row still keyed
        // by the legacy client-generated `visitor-<uuid>` id.
        const legacyVisitorId = getDemoVisitorId();
        const localState = loadLocalDemoState();
        hasLoadedLocalStateRef.current = true;
        const hasLegacyVisitor = Boolean(legacyVisitorId && legacyVisitorId !== ownerId);

        let ownedRemoteStateFailed = false;
        const [
          ownedRemoteLoad,
          legacyRemoteLoad,
          ownedTableRelations,
          legacyTableRelations,
          ownedLegacyBlobRelations,
          legacyBlobRelations,
        ] = await Promise.all([
          loadRemoteDemoStateWithPresence(ownerId).catch((error) => {
            console.warn("Unable to hydrate Oculi state from Supabase.", error);
            ownedRemoteStateFailed = true;
            return { state: createInitialDemoState(), rowExists: false };
          }),
          hasLegacyVisitor
            ? loadRemoteDemoStateWithPresence(legacyVisitorId).catch(() => ({
                state: createInitialDemoState(),
                rowExists: false,
              }))
            : Promise.resolve({ state: createInitialDemoState(), rowExists: false }),
          loadRemoteUserRelations(ownerId),
          hasLegacyVisitor
            ? loadRemoteUserRelations(legacyVisitorId)
            : Promise.resolve(emptyRelations()),
          loadLegacyRelationsFromStateRow(ownerId),
          hasLegacyVisitor
            ? loadLegacyRelationsFromStateRow(legacyVisitorId)
            : Promise.resolve(emptyRelations()),
        ]);

        if (isStale()) return;

        const mergedState = mergeBootstrapStates({
          localState,
          legacyRemote: legacyRemoteLoad,
          ownedRemote: ownedRemoteLoad,
        });

        const mergedRelations = buildBootstrapRelations({
          localState,
          legacyBlobRelations,
          ownedBlobRelations: ownedLegacyBlobRelations,
          legacyTableRelations,
          ownedTableRelations,
        });
        const reconciledRelations = preserveTouchedRelations(
          mergedRelations,
          stateRef.current,
          userTouchedStateRef.current,
        );
        const bootstrappedState = applyBootstrapState(
          stateRef.current,
          mergedState,
          reconciledRelations,
          userTouchedStateRef.current,
        );
        const next: DemoState = {
          ...bootstrappedState,
          uploadedPhotos: bootstrappedState.uploadedPhotos.map((photo) =>
            photo.userId === legacyVisitorId ? { ...photo, userId: ownerId } : photo,
          ),
        };
        stateRef.current = next;
        setState(next);
        saveLocalDemoState(next);

        // Make the reconciled relations durable in the owner's per-entity
        // tables going forward (idempotent) -- but never
        // migrate up saved/followed relations that are still exactly the
        // untouched demo defaults (docs/demo-to-product-implementation.md
        // item 1 / LOOP.md Task 6a). Local state keeps showing the demo
        // defaults either way; this only gates what becomes a durable,
        // publicly-counted row.
        const migratedRelations = relationsToMigrateUp(reconciledRelations);
        const bootstrapSavedPlaceProofIds = durableSavedPlaceProofIds(
          legacyTableRelations.savedPlaceIds,
          ownedLegacyBlobRelations.savedPlaceIds,
          legacyBlobRelations.savedPlaceIds,
        );
        await reconcileOwnedRelations(
          ownerId,
          { ...migratedRelations, savedPlaceIds: reconciledRelations.savedPlaceIds },
          ownedTableRelations,
          relationWritesRef.current,
          bootstrapSavedPlaceProofIds,
        );
        const durableOwnedRelations = await loadRelationsAfterRelationWrites(
          ownerId,
          relationWritesRef.current,
        );
        if (isStale()) return;
        countedRelationsRef.current = relationSets(durableOwnedRelations);
        confirmedRelationsRef.current = relationSets(durableOwnedRelations);
        canPersistRemoteStateRef.current = !ownedRemoteStateFailed;
        if (ownedRemoteStateFailed) setPersistenceStatus("failed");
        setHasLoadedRemoteState(true);
      }

      const remoteCatalog = await loadCatalogAfterRelationWrites(relationWritesRef.current).catch(
        (error) => {
          console.warn("Unable to hydrate Oculi catalog from Supabase.", error);
          return fallbackCatalogLoad(error);
        },
      );
      if (isStale()) return;
      applyExplicitRelationIntent(
        countedRelationsRef.current,
        stateRef.current,
        explicitRelationIdsRef.current,
      );
      hasResolvedCountedRelationsRef.current = true;
      setCatalog(remoteCatalog.catalog);
      setCatalogLoadError(remoteCatalog.authoritative ? null : remoteCatalog.errorMessage ?? "Catalog unavailable.");
      setHasLoadedRemoteCatalog(true);
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced whole-state save for the remaining scalar/session fields.
  // Relations are persisted through their granular table calls below.
  useEffect(() => {
    if (!hasLoadedRemoteState) return;

    const timeout = window.setTimeout(() => {
      if (
        isRemoteStateEnabled() &&
        authUser &&
        canPersistRemoteStateRef.current &&
        !isChangingIdentityRef.current
      ) {
        schedulerRef.current?.run({ state, ownerId: authUser.id });
      }
    }, 350);

    return () => window.clearTimeout(timeout);
  }, [authUser, hasLoadedRemoteState, state]);

  // Signed private-photo URLs are intentionally short-lived for moderation.
  // Refresh the catalog before expiry and whenever a backgrounded tab becomes
  // visible again; otherwise a long-lived page would eventually hand newly
  // mounted images an expired bearer URL.
  useEffect(() => {
    if (!isRemoteStateEnabled() || !hasLoadedRemoteCatalog) return;
    let cancelled = false;
    const generation = identityGenerationRef.current;

    const refresh = async () => {
      if (isChangingIdentityRef.current) return;
      const refreshed = await loadCatalogAfterRelationWrites(relationWritesRef.current).catch(
        (error) => fallbackCatalogLoad(error),
      );
      if (cancelled || generation !== identityGenerationRef.current) return;
      setCatalog(refreshed.catalog);
      setCatalogLoadError(
        refreshed.authoritative ? null : refreshed.errorMessage ?? "Catalog unavailable.",
      );
    };
    const interval = window.setInterval(() => void refresh(), PHOTO_SIGNED_URL_REFRESH_MS);
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [authUser?.id, hasLoadedRemoteCatalog]);

  const value = useMemo<DemoContextValue>(() => {
    // Descendant passive effects run before this provider's bootstrap
    // effect. Read localStorage on the first action so a deep-linked view
    // cannot record against createInitialDemoState and overwrite an
    // explicit local unsave before bootstrap reads it.
    const currentState = () => {
      if (!hasLoadedLocalStateRef.current) {
        stateRef.current = loadLocalDemoState();
        hasLoadedLocalStateRef.current = true;
      }
      return stateRef.current;
    };
    const updateImmediately = (fn: (state: DemoState) => DemoState) => {
      const next = fn(currentState());
      stateRef.current = next;
      setState(next);
      // Browser-local durability should not depend on the 350ms remote
      // debounce; a quick reload immediately after an unsave/edit must keep
      // the action. The debounced effect still handles the remote scalar row.
      saveLocalDemoState(next);
    };
    const markTouched = (...keys: DemoStateKey[]) => {
      keys.forEach((key) => userTouchedStateRef.current.add(key));
    };
    const optimisticRelationDelta = (
      key: keyof ExplicitRelationSets,
      id: string,
      selected: boolean,
    ): number | null => {
      explicitRelationIdsRef.current[key].add(id);
      if (!hasResolvedCountedRelationsRef.current) return null;

      const countedIds = countedRelationsRef.current[key];
      const wasCounted = countedIds.has(id);
      if (selected) countedIds.add(id);
      else countedIds.delete(id);
      return wasCounted === selected ? 0 : selected ? 1 : -1;
    };
    const nextRelationIntentVersion = (writeKey: string) => {
      const nextVersion = (relationIntentVersionsRef.current.get(writeKey) ?? 0) + 1;
      relationIntentVersionsRef.current.set(writeKey, nextVersion);
      return nextVersion;
    };
    const finishRelationWrite = (
      writeKey: string,
      key: keyof ExplicitRelationSets,
      id: string,
      selected: boolean,
      intentVersion: number,
      result: RelationWriteResult,
      identityGeneration: number,
    ) => {
      if (identityGeneration !== identityGenerationRef.current) return;
      if (result === "success") {
        if (selected) confirmedRelationsRef.current[key].add(id);
        else confirmedRelationsRef.current[key].delete(id);
        return;
      }
      if (result !== "failed" || relationIntentVersionsRef.current.get(writeKey) !== intentVersion) {
        return;
      }

      // The final retry failed. Restore the last DB-confirmed selection so a
      // failed optimistic delete cannot silently reappear only after reload.
      const confirmedSelected = confirmedRelationsRef.current[key].has(id);
      const currentlySelected = currentState()[key].includes(id);
      if (currentlySelected !== confirmedSelected) {
        updateImmediately((prev) => {
          const nextIds = confirmedSelected
            ? prev[key].includes(id)
              ? prev[key]
              : [...prev[key], id]
            : prev[key].filter((item) => item !== id);
          const next = { ...prev, [key]: nextIds } as DemoState;
          if (key === "likedPhotoIds") {
            next.uploadedPhotos = adjustPhotoLikeCount(
              prev.uploadedPhotos,
              id,
              confirmedSelected ? 1 : -1,
            );
          }
          return next;
        });
      }

      const countedIds = countedRelationsRef.current[key];
      const wasCounted = countedIds.has(id);
      if (confirmedSelected) countedIds.add(id);
      else countedIds.delete(id);
      const rollbackDelta = wasCounted === confirmedSelected ? 0 : confirmedSelected ? 1 : -1;
      if (!rollbackDelta) return;

      setCatalog((prev) => {
        if (key === "savedPlaceIds") {
          return { ...prev, places: adjustPlaceSaveCount(prev.places, id, rollbackDelta) };
        }
        if (key === "followedUserIds") {
          return { ...prev, users: adjustUserFollowerCount(prev.users, id, rollbackDelta) };
        }
        return { ...prev, photos: adjustPhotoLikeCount(prev.photos, id, rollbackDelta) };
      });
    };
    const users = catalog.users;
    const areas = catalog.areas;
    const places = catalog.places;
    const seedPhotos = catalog.photos;

    // `viewerId` is the real identity for this visitor -- the authenticated
    // Supabase user (`stateOwnerId`, which resolves to `session.user.id` for
    // both anonymous and Google-linked sessions, see the bootstrap effect
    // above), not the fictional `currentUserId` seed persona from
    // lib/data.ts (docs/demo-to-product-implementation.md item 3: retiring
    // `user-guest` as "you"). `seedCurrentUser` is only consulted for its
    // *display* fields (name "John Doe", avatar, bio, etc.) -- the anonymous
    // visitor's default, editable display profile -- never for identity.
    // Before the auth bootstrap effect resolves, `stateOwnerId` is still its
    // initial placeholder value (the fictional `currentUserId`), so this
    // still renders sensibly during that brief loading window; no remote
    // write ever uses `viewerId` directly (see `resolveOwnerId` below, which
    // waits on `hasLoadedRemoteState`/`ensureAuthSession` instead).
    const viewerId = stateOwnerId;
    const seedCurrentUser = users.find((user) => user.id === currentUserId) ?? users[0];
    const viewerCatalogUser = users.find((user) => user.id === viewerId);
    const currentUser = buildCurrentUser(seedCurrentUser, viewerId, state.profile, {
      followerCount: viewerCatalogUser?.followerCount ?? 0,
      followingCount: hasResolvedCountedRelationsRef.current
        ? countedRelationsRef.current.followedUserIds.size
        : 0,
    });
    const visibleUsers = buildVisibleUsers(users, viewerId, currentUser);

    // Resolves the real owner id for a remote write, waiting on the
    // in-flight auth bootstrap rather than ever falling back to the
    // fictional `currentUserId` seed persona. `ensureAuthSession` is
    // single-flight (lib/auth-session.ts), so calling it again here after
    // bootstrap has already run is a cheap no-op that returns the same
    // session.
    const resolveOwnerId = async (): Promise<string | null> => {
      if (isChangingIdentityRef.current) return recoveringOwnerIdRef.current;
      if (!isRemoteStateEnabled()) return getDemoVisitorId();
      if (authUser) return authUser.id;
      const session = await ensureAuthSession();
      if (!session) return null;

      // Auth can recover after the initial anonymous bootstrap failed. Adopt
      // that session immediately; otherwise uploads would be written under
      // the recovered uid while the UI kept filtering as the visitor id.
      if (hasLoadedRemoteState && !authUser) {
        const recoveredOwnerId = session.user.id;
        const legacyVisitorId = getDemoVisitorId();
        const recoveryGeneration = identityGenerationRef.current + 1;
        identityGenerationRef.current = recoveryGeneration;
        isChangingIdentityRef.current = true;
        recoveringOwnerIdRef.current = recoveredOwnerId;
        canPersistRemoteStateRef.current = false;
        setHasLoadedRemoteState(false);
        setHasLoadedRemoteCatalog(false);
        setStateOwnerId(recoveredOwnerId);
        setAuthUser(sessionToAuthUser(session));
        hasResolvedCountedRelationsRef.current = false;

        void (async () => {
          const localAtRecovery = stateRef.current;
          const [remoteLoad, legacyBlobRelations, existingRelations] = await Promise.all([
            loadRemoteDemoStateWithPresence(recoveredOwnerId),
            loadLegacyRelationsFromStateRow(recoveredOwnerId),
            loadRemoteUserRelations(recoveredOwnerId),
          ]);
          if (identityGenerationRef.current !== recoveryGeneration) return;

          const mergedBeforeReplay = buildBootstrapRelations({
            localState: localAtRecovery,
            legacyBlobRelations: emptyRelations(),
            ownedBlobRelations: legacyBlobRelations,
            legacyTableRelations: emptyRelations(),
            ownedTableRelations: existingRelations,
          });
          const recoverySavedPlaceProofIds = durableSavedPlaceProofIds(
            legacyBlobRelations.savedPlaceIds,
          );
          await reconcileOwnedRelations(
            recoveredOwnerId,
            {
              ...relationsToMigrateUp(mergedBeforeReplay),
              savedPlaceIds: mergedBeforeReplay.savedPlaceIds,
            },
            existingRelations,
            relationWritesRef.current,
            recoverySavedPlaceProofIds,
          );
          await replayExplicitRelations(
            recoveredOwnerId,
            stateRef.current,
            explicitRelationIdsRef.current,
            relationWritesRef.current,
            existingRelations.savedPlaceIds,
            recoverySavedPlaceProofIds,
          );
          const durableRelations = await loadRelationsAfterRelationWrites(
            recoveredOwnerId,
            relationWritesRef.current,
          );
          if (identityGenerationRef.current !== recoveryGeneration) return;

          const current = stateRef.current;
          const mergedRelations = buildBootstrapRelations({
            localState: current,
            legacyBlobRelations: emptyRelations(),
            ownedBlobRelations: legacyBlobRelations,
            legacyTableRelations: emptyRelations(),
            ownedTableRelations: durableRelations,
          });
          const truthfulRelations = applyDurableExplicitTruth(
            mergedRelations,
            durableRelations,
            explicitRelationIdsRef.current,
          );
          const recoveredBaseState = mergeBootstrapStates({
            localState: localAtRecovery,
            legacyRemote: { state: createInitialDemoState(), rowExists: false },
            ownedRemote: remoteLoad,
          });
          const nextState = applyBootstrapState(
            current,
            recoveredBaseState,
            truthfulRelations,
            userTouchedStateRef.current,
          );
          nextState.uploadedPhotos = nextState.uploadedPhotos.map((photo) =>
            photo.userId === legacyVisitorId ? { ...photo, userId: recoveredOwnerId } : photo,
          );
          stateRef.current = nextState;
          setState(nextState);
          saveLocalDemoState(nextState);
          countedRelationsRef.current = relationSets(durableRelations);
          confirmedRelationsRef.current = relationSets(durableRelations);
          const recoveredCatalog = await loadCatalogAfterRelationWrites(relationWritesRef.current).catch(
            (error) => fallbackCatalogLoad(error),
          );
          if (identityGenerationRef.current !== recoveryGeneration) return;
          hasResolvedCountedRelationsRef.current = true;
          setCatalog(recoveredCatalog.catalog);
          setCatalogLoadError(
            recoveredCatalog.authoritative ? null : recoveredCatalog.errorMessage ?? "Catalog unavailable.",
          );
          setHasLoadedRemoteState(true);
          setHasLoadedRemoteCatalog(true);
          canPersistRemoteStateRef.current = true;
          recoveringOwnerIdRef.current = null;
          isChangingIdentityRef.current = false;
        })().catch((error) => {
          if (identityGenerationRef.current !== recoveryGeneration) return;
          console.warn("Unable to finish recovering the Oculi session.", error);
          setPersistenceStatus("failed");
          setHasLoadedRemoteState(true);
          setHasLoadedRemoteCatalog(true);
          canPersistRemoteStateRef.current = false;
          recoveringOwnerIdRef.current = null;
          isChangingIdentityRef.current = false;
        });
      }

      return session.user.id;
    };
    const mutationsAreBlocked = () =>
      isChangingIdentityRef.current && recoveringOwnerIdRef.current === null;

    return {
      state,
      users: visibleUsers,
      areas,
      places,
      topPlaces: sortTopPlaces(places),
      photos: mergeVisiblePhotos(state.uploadedPhotos, seedPhotos, viewerId, currentUserId),
      currentUser,
      currentUserId: viewerId,
      savedPlaceIds: state.savedPlaceIds,
      itineraryPlaceIds: state.itineraryPlaceIds,
      followedUserIds: state.followedUserIds,
      likedPhotoIds: state.likedPhotoIds,
      isRemoteBacked: isRemoteStateEnabled(),
      hasLoadedRemoteState,
      hasLoadedRemoteCatalog,
      catalogLoadError,
      accountTransitionError,
      persistenceStatus,
      retryPersistence: () => {
        if (isChangingIdentityRef.current) return;
        if (!canPersistRemoteStateRef.current) {
          // Re-run authoritative hydration before permitting another scalar
          // write; retrying the fallback payload directly could overwrite an
          // account row whose previous read failed.
          if (typeof window !== "undefined") window.location.reload();
          return;
        }
        schedulerRef.current?.retryNow();
      },
      authUser,
      signInWithGoogle: () => {
        const redirectTo = typeof window !== "undefined" ? `${window.location.origin}/auth/callback` : "";
        return signInWithGoogleUpgrade(redirectTo);
      },
      signOutOfAccount: async () => {
        setAccountTransitionError(null);
        const previousState = stateRef.current;
        const previousCatalog = catalog;
        const previousCatalogError = catalogLoadError;
        const previousOwnerId = stateOwnerId;
        const previousAuthUser = authUser;
        const previousCanPersistRemoteState = canPersistRemoteStateRef.current;
        const signOutGeneration = identityGenerationRef.current + 1;
        identityGenerationRef.current = signOutGeneration;
        isChangingIdentityRef.current = true;
        recoveringOwnerIdRef.current = null;
        canPersistRemoteStateRef.current = false;
        const scalarScheduler = schedulerRef.current;
        scalarScheduler?.dispose();
        setPersistenceStatus(null);
        setHasLoadedRemoteState(false);
        setHasLoadedRemoteCatalog(false);
        setAuthUser(null);

        // Remove account-private state immediately instead of leaving the
        // former user's uploads (including owner-visible rejected rows) on
        // screen while the new anonymous session is being created.
        const publicFallbackState = createInitialDemoState();
        const fallbackOwnerId = getDemoVisitorId();
        hasResolvedCountedRelationsRef.current = false;
        hasLoadedLocalStateRef.current = true;
        stateRef.current = publicFallbackState;
        setStateOwnerId(fallbackOwnerId);
        setState(publicFallbackState);
        setCatalog(seedCatalog);
        setCatalogLoadError(null);
        saveLocalDemoState(publicFallbackState);

        await Promise.all([
          drainRelationWrites(relationWritesRef.current),
          scalarScheduler?.whenIdle(),
        ]);
        const signOutResult: FreshAnonymousSessionResult =
          await signOutToFreshAnonymousSession();
        if (identityGenerationRef.current !== signOutGeneration) {
          return { ok: false as const, signedOut: false, error: "Account transition was superseded." };
        }

        if (!signOutResult.ok) {
          setAccountTransitionError(
            signOutResult.signedOut
              ? `Signed out, but couldn't start a new visitor session: ${signOutResult.error}`
              : `Couldn't sign out: ${signOutResult.error}`,
          );
          if (!signOutResult.signedOut && previousAuthUser) {
            // The linked session is still active. Restore one coherent account
            // and re-read its durable relations so writes that completed while
            // the public fallback was on screen are reflected accurately.
            const durableRelations = await loadRelationsAfterRelationWrites(
              previousAuthUser.id,
              relationWritesRef.current,
            );
            if (identityGenerationRef.current !== signOutGeneration) {
              return signOutResult;
            }
            const restoredMergedRelations = buildBootstrapRelations({
              localState: previousState,
              legacyBlobRelations: emptyRelations(),
              ownedBlobRelations: emptyRelations(),
              legacyTableRelations: emptyRelations(),
              ownedTableRelations: durableRelations,
            });
            const restoredRelations = applyDurableExplicitTruth(
              restoredMergedRelations,
              durableRelations,
              explicitRelationIdsRef.current,
            );
            const restoredState: DemoState = { ...previousState, ...restoredRelations };
            stateRef.current = restoredState;
            setState(restoredState);
            saveLocalDemoState(restoredState);
            setStateOwnerId(previousOwnerId);
            setAuthUser(previousAuthUser);
            canPersistRemoteStateRef.current = previousCanPersistRemoteState;
            countedRelationsRef.current = relationSets(durableRelations);
            confirmedRelationsRef.current = relationSets(durableRelations);
            hasResolvedCountedRelationsRef.current = true;
            const restoredCatalog = await loadCatalogAfterRelationWrites(
              relationWritesRef.current,
            ).catch(() => ({
              catalog: previousCatalog,
              authoritative: previousCatalogError === null,
              errorMessage: previousCatalogError ?? undefined,
            }));
            if (identityGenerationRef.current !== signOutGeneration) {
              return signOutResult;
            }
            setCatalog(restoredCatalog.catalog);
            setCatalogLoadError(
              restoredCatalog.authoritative
                ? null
                : restoredCatalog.errorMessage ?? "Catalog unavailable.",
            );
          } else {
            // Sign-out succeeded but creating the replacement identity failed.
            // Stay on the already-cleared public seed; never ask the catalog
            // loader to inspect a possibly stale/ambiguous auth session.
            userTouchedStateRef.current.clear();
            explicitRelationIdsRef.current = explicitRelationSets();
            relationIntentVersionsRef.current.clear();
            countedRelationsRef.current = relationSets();
            confirmedRelationsRef.current = relationSets();
            hasResolvedCountedRelationsRef.current = true;
            setCatalog(seedCatalog);
            setCatalogLoadError("Signed out, but a fresh anonymous session could not be started.");
          }
          setHasLoadedRemoteState(true);
          setHasLoadedRemoteCatalog(true);
          isChangingIdentityRef.current = false;
          return signOutResult;
        }

        userTouchedStateRef.current.clear();
        explicitRelationIdsRef.current = explicitRelationSets();
        relationIntentVersionsRef.current.clear();
        const ownerId = signOutResult.session.user.id;
        const freshAuthUser = sessionToAuthUser(signOutResult.session);
        if (!freshAuthUser) {
          setAccountTransitionError("Signed out, but the fresh session had no user.");
          isChangingIdentityRef.current = false;
          return { ok: false as const, signedOut: true, error: "The fresh session had no user." };
        }
        setStateOwnerId(ownerId);
        setAuthUser(freshAuthUser);
        let freshStateLoadFailed = false;
        const [freshState, freshRelations] = await Promise.all([
          loadRemoteDemoState(ownerId).catch(() => {
            freshStateLoadFailed = true;
            return createInitialDemoState();
          }),
          loadRelationsAfterRelationWrites(ownerId, relationWritesRef.current),
        ]);
        if (identityGenerationRef.current !== signOutGeneration) {
          return { ok: false as const, signedOut: true, error: "Account transition was superseded." };
        }
        const freshDisplayRelations = buildBootstrapRelations({
          localState: createInitialDemoState(),
          legacyBlobRelations: emptyRelations(),
          ownedBlobRelations: emptyRelations(),
          legacyTableRelations: emptyRelations(),
          ownedTableRelations: freshRelations,
        });
        const freshStateWithRelations: DemoState = {
          ...freshState,
          ...freshDisplayRelations,
        };
        hasLoadedLocalStateRef.current = true;
        stateRef.current = freshStateWithRelations;
        setState(freshStateWithRelations);
        saveLocalDemoState(freshStateWithRelations);
        countedRelationsRef.current = relationSets(freshRelations);
        confirmedRelationsRef.current = relationSets(freshRelations);
        const freshCatalog = await loadCatalogAfterRelationWrites(relationWritesRef.current).catch(
          (error) => fallbackCatalogLoad(error),
        );
        if (identityGenerationRef.current !== signOutGeneration) {
          return { ok: false as const, signedOut: true, error: "Account transition was superseded." };
        }
        applyExplicitRelationIntent(
          countedRelationsRef.current,
          stateRef.current,
          explicitRelationIdsRef.current,
        );
        hasResolvedCountedRelationsRef.current = true;
        setCatalog(freshCatalog.catalog);
        setCatalogLoadError(
          freshCatalog.authoritative ? null : freshCatalog.errorMessage ?? "Catalog unavailable.",
        );
        setHasLoadedRemoteState(true);
        setHasLoadedRemoteCatalog(true);
        canPersistRemoteStateRef.current = !freshStateLoadFailed;
        if (freshStateLoadFailed) setPersistenceStatus("failed");
        isChangingIdentityRef.current = false;
        return { ok: true as const, authUser: freshAuthUser };
      },
      recordPhotoView: (photo, discoveryActiveIndex) => {
        if (mutationsAreBlocked()) return;
        markTouched(
          "viewedPhotoIds",
          "viewedPlaceIds",
          "placeViews",
          "lastViewedPlaceId",
          "lastDiscoveryPlaceId",
          "discoveryActiveIndex",
        );
        updateImmediately((prev) => {
          const next = recordPlaceViewInState(prev, photo.placeId, discoveryActiveIndex);
          return {
            ...next,
            viewedPhotoIds: next.viewedPhotoIds.includes(photo.id)
              ? next.viewedPhotoIds
              : [...next.viewedPhotoIds, photo.id],
          };
        });
        // Upserts one (user, photo) row -- `viewed_at` bumps on repeat views
        // instead of an ever-growing array (docs/demo-to-product-audit.md item 6).
        if (isRemoteStateEnabled()) {
          void enqueueRelationWrite(relationWritesRef.current, `viewed:${photo.id}`, async () => {
            const ownerId = await resolveOwnerId();
            if (!ownerId) return false;
            await markPhotoViewedRemote(ownerId, photo.id);
          });
        }
      },
      recordPlaceView: (placeId, discoveryActiveIndex) => {
        if (mutationsAreBlocked()) return;
        markTouched(
          "viewedPlaceIds",
          "placeViews",
          "lastViewedPlaceId",
          "lastDiscoveryPlaceId",
          "discoveryActiveIndex",
        );
        updateImmediately((prev) => recordPlaceViewInState(prev, placeId, discoveryActiveIndex));
      },
      toggleSavedPlace: (placeId) => {
        if (mutationsAreBlocked()) return;
        markTouched("savedPlaceIds");
        const nextSaved = !currentState().savedPlaceIds.includes(placeId);
        updateImmediately((prev) => ({ ...prev, savedPlaceIds: toggleId(prev.savedPlaceIds, placeId) }));
        const countDelta = optimisticRelationDelta("savedPlaceIds", placeId, nextSaved);
        if (countDelta) {
          setCatalog((prev) => ({
            ...prev,
            places: adjustPlaceSaveCount(prev.places, placeId, countDelta),
          }));
        }
        // Single row insert/delete, not a whole-state upsert.
        if (isRemoteStateEnabled()) {
          const writeKey = `saved:${placeId}`;
          const intentVersion = nextRelationIntentVersion(writeKey);
          const writeGeneration = identityGenerationRef.current;
          void enqueueRelationWrite(relationWritesRef.current, writeKey, async () => {
            const ownerId = await resolveOwnerId();
            if (!ownerId) return false;
            await setSavedPlaceRemote(ownerId, placeId, nextSaved);
          }).then((result) =>
            finishRelationWrite(
              writeKey,
              "savedPlaceIds",
              placeId,
              nextSaved,
              intentVersion,
              result,
              writeGeneration,
            ),
          );
        }
      },
      // The itinerary is an ordered, session-style list kept in the state
      // blob (like viewedPlaceIds/placeViews) -- not one of the four relation
      // tables -- so these actions persist through the debounced whole-state
      // save rather than a granular remote helper.
      addToItinerary: (placeId) => {
        if (mutationsAreBlocked()) return;
        markTouched("itineraryPlaceIds");
        updateImmediately((prev) =>
          prev.itineraryPlaceIds.includes(placeId)
            ? prev
            : { ...prev, itineraryPlaceIds: [...prev.itineraryPlaceIds, placeId] },
        );
      },
      removeFromItinerary: (placeId) => {
        if (mutationsAreBlocked()) return;
        markTouched("itineraryPlaceIds");
        updateImmediately((prev) => ({
          ...prev,
          itineraryPlaceIds: prev.itineraryPlaceIds.filter((id) => id !== placeId),
        }));
      },
      reorderItinerary: (placeId, nextIndex) => {
        if (mutationsAreBlocked()) return;
        markTouched("itineraryPlaceIds");
        updateImmediately((prev) => {
          const index = prev.itineraryPlaceIds.indexOf(placeId);
          if (index < 0 || nextIndex < 0 || nextIndex >= prev.itineraryPlaceIds.length || index === nextIndex) {
            return prev;
          }
          const itineraryPlaceIds = [...prev.itineraryPlaceIds];
          const [moved] = itineraryPlaceIds.splice(index, 1);
          itineraryPlaceIds.splice(nextIndex, 0, moved);
          return { ...prev, itineraryPlaceIds };
        });
      },
      toggleFollowUser: (userId) => {
        if (mutationsAreBlocked()) return;
        if (userId === viewerId) return;
        markTouched("followedUserIds");
        const nextFollowed = !currentState().followedUserIds.includes(userId);
        updateImmediately((prev) => ({ ...prev, followedUserIds: toggleId(prev.followedUserIds, userId) }));
        const countDelta = optimisticRelationDelta("followedUserIds", userId, nextFollowed);
        if (countDelta) {
          setCatalog((prev) => ({
            ...prev,
            users: adjustUserFollowerCount(prev.users, userId, countDelta),
          }));
        }
        if (isRemoteStateEnabled()) {
          const writeKey = `followed:${userId}`;
          const intentVersion = nextRelationIntentVersion(writeKey);
          const writeGeneration = identityGenerationRef.current;
          void enqueueRelationWrite(relationWritesRef.current, writeKey, async () => {
            const ownerId = await resolveOwnerId();
            if (!ownerId) return false;
            await setFollowedUserRemote(ownerId, userId, nextFollowed);
          }).then((result) =>
            finishRelationWrite(
              writeKey,
              "followedUserIds",
              userId,
              nextFollowed,
              intentVersion,
              result,
              writeGeneration,
            ),
          );
        }
      },
      togglePhotoLike: (photoId) => {
        if (mutationsAreBlocked()) return;
        markTouched("likedPhotoIds", "uploadedPhotos");
        const nextLiked = !currentState().likedPhotoIds.includes(photoId);
        updateImmediately((prev) => ({
          ...prev,
          likedPhotoIds: toggleId(prev.likedPhotoIds, photoId),
          uploadedPhotos: adjustPhotoLikeCount(prev.uploadedPhotos, photoId, nextLiked ? 1 : -1),
        }));
        const countDelta = optimisticRelationDelta("likedPhotoIds", photoId, nextLiked);
        if (countDelta) {
          setCatalog((prev) => ({
            ...prev,
            photos: adjustPhotoLikeCount(prev.photos, photoId, countDelta),
          }));
        }
        if (isRemoteStateEnabled()) {
          const writeKey = `liked:${photoId}`;
          const intentVersion = nextRelationIntentVersion(writeKey);
          const writeGeneration = identityGenerationRef.current;
          void enqueueRelationWrite(relationWritesRef.current, writeKey, async () => {
            const ownerId = await resolveOwnerId();
            if (!ownerId) return false;
            await setLikedPhotoRemote(ownerId, photoId, nextLiked);
          }).then((result) =>
            finishRelationWrite(
              writeKey,
              "likedPhotoIds",
              photoId,
              nextLiked,
              intentVersion,
              result,
              writeGeneration,
            ),
          );
        }
      },
      updateProfile: (profile) => {
        if (mutationsAreBlocked()) return;
        markTouched("profile");
        updateImmediately((prev) => ({
          ...prev,
          profile: {
            ...profile,
            username: profile.username.startsWith("@") ? profile.username : `@${profile.username}`,
            favoriteTags: Array.from(
              new Set(profile.favoriteTags.map((tag) => tag.trim().toLowerCase()).filter(Boolean)),
            ).slice(0, 8),
          },
        }));
      },
      addPhoto: async (input) => {
        if (mutationsAreBlocked()) {
          throw new Error("Your account is changing. Wait a moment, then try the upload again.");
        }
        const resolvedOwnerId = await resolveOwnerId();
        if (isRemoteStateEnabled() && !resolvedOwnerId) {
          throw new Error("Couldn't establish a secure upload session. Check your connection and try again.");
        }
        const photoOwnerId = resolvedOwnerId ?? getDemoVisitorId();
        const place = places.find((item) => item.id === input.placeId);
        const id = makeId("upload");
        const { file, ...photoInput } = input;
        const photo: Photo = {
          ...photoInput,
          id,
          // Real uploads are attributed to the real viewer, never the
          // fictional `user-guest` seed persona (docs/demo-to-product-implementation.md
          // item 3). `public.photos`'s own `owner_id` column (set from
          // `auth.uid()` by the DB default, see saveRemoteCatalogPhoto) is
          // the actual source of truth once this photo is hydrated back from
          // Supabase -- this local field just keeps the freshly-added photo
          // displaying correctly before that round trip completes.
          userId: photoOwnerId,
          likeCount: 0,
          createdAt: new Date().toISOString(),
          locationLabel: input.locationLabel || place?.fuzzyLocationLabel || "Selected Oculi place",
          tags: input.tags ?? [],
        };
        markTouched("uploadedPhotos");
        updateImmediately((prev) => ({ ...prev, uploadedPhotos: [photo, ...prev.uploadedPhotos] }));
        // Wait for a resolved real owner id (never the placeholder) before
        // any remote write, including the Storage upload path -- see
        // `resolveOwnerId` above.
        if (resolvedOwnerId && isRemoteStateEnabled()) {
          if (!file) {
            updateImmediately((prev) => ({
              ...prev,
              uploadedPhotos: prev.uploadedPhotos.filter((item) => item.id !== id),
            }));
            throw new Error("Choose a photo file to publish.");
          }

          let storagePath: string | null = null;
          try {
            const uploaded = await uploadPhotoFile(file, id, resolvedOwnerId);
            storagePath = uploaded.storagePath;
            const remotePhoto = { ...photo, imageUrl: uploaded.signedUrl };
            await saveRemoteCatalogPhoto(remotePhoto, uploaded.storagePath);
            updateImmediately((prev) => ({
              ...prev,
              uploadedPhotos: prev.uploadedPhotos.map((item) =>
                item.id === id ? remotePhoto : item,
              ),
            }));
            return remotePhoto;
          } catch (error) {
            updateImmediately((prev) => ({
              ...prev,
              uploadedPhotos: prev.uploadedPhotos.filter((item) => item.id !== id),
            }));
            if (storagePath && !shouldPreserveUploadedPhotoObject(error)) {
              await deleteUploadedPhotoFile(storagePath).catch((cleanupError) => {
                console.warn("Unable to clean up a failed Oculi photo upload.", cleanupError);
              });
            }
            throw error;
          }
        }
        return photo;
      },
      resetDemoState: async () => {
        if (mutationsAreBlocked()) return;
        const resetGeneration = identityGenerationRef.current + 1;
        identityGenerationRef.current = resetGeneration;
        isChangingIdentityRef.current = true;
        recoveringOwnerIdRef.current = null;
        canPersistRemoteStateRef.current = false;
        const scalarScheduler = schedulerRef.current;
        scalarScheduler?.dispose();
        setPersistenceStatus(null);
        setHasLoadedRemoteState(false);
        setHasLoadedRemoteCatalog(false);
        const initialState = createInitialDemoState();
        (Object.keys(initialState) as DemoStateKey[]).forEach((key) => userTouchedStateRef.current.add(key));
        stateRef.current = initialState;
        setState(initialState);
        setCatalog(seedCatalog);
        setCatalogLoadError(null);
        resetLocalDemoState();
        try {
          await Promise.all([
            drainRelationWrites(relationWritesRef.current),
            scalarScheduler?.whenIdle(),
          ]);
          if (authUser) await resetRemoteDemoState(authUser.id);
          if (identityGenerationRef.current !== resetGeneration) return;

          explicitRelationIdsRef.current = explicitRelationSets();
          relationIntentVersionsRef.current.clear();
          const durableRelations = authUser
            ? await loadRelationsAfterRelationWrites(authUser.id, relationWritesRef.current)
            : emptyRelations();
          if (identityGenerationRef.current !== resetGeneration) return;
          countedRelationsRef.current = relationSets(durableRelations);
          confirmedRelationsRef.current = relationSets(durableRelations);
          hasResolvedCountedRelationsRef.current = true;

          if (authUser) {
            const refreshed = await loadCatalogAfterRelationWrites(relationWritesRef.current).catch(
              (error) => fallbackCatalogLoad(error),
            );
            if (identityGenerationRef.current !== resetGeneration) return;
            setCatalog(refreshed.catalog);
            setCatalogLoadError(
              refreshed.authoritative ? null : refreshed.errorMessage ?? "Catalog unavailable.",
            );
          }
          setHasLoadedRemoteState(true);
          setHasLoadedRemoteCatalog(true);
          canPersistRemoteStateRef.current = true;
        } catch (error) {
          if (identityGenerationRef.current === resetGeneration) {
            console.warn("Unable to reset Oculi state completely.", error);
            setPersistenceStatus("failed");
            const durableRelations = authUser
              ? await loadRelationsAfterRelationWrites(authUser.id, relationWritesRef.current)
              : emptyRelations();
            if (identityGenerationRef.current !== resetGeneration) return;
            countedRelationsRef.current = relationSets(durableRelations);
            confirmedRelationsRef.current = relationSets(durableRelations);
            hasResolvedCountedRelationsRef.current = true;
            const recoveredRelations = buildBootstrapRelations({
              localState: initialState,
              legacyBlobRelations: emptyRelations(),
              ownedBlobRelations: emptyRelations(),
              legacyTableRelations: emptyRelations(),
              ownedTableRelations: durableRelations,
            });
            const recoveredState = { ...initialState, ...recoveredRelations };
            stateRef.current = recoveredState;
            setState(recoveredState);
            saveLocalDemoState(recoveredState);
            if (authUser) {
              const refreshed = await loadCatalogAfterRelationWrites(
                relationWritesRef.current,
              ).catch(() => fallbackCatalogLoad(error));
              if (identityGenerationRef.current !== resetGeneration) return;
              setCatalog(refreshed.catalog);
              setCatalogLoadError(
                refreshed.authoritative
                  ? null
                  : refreshed.errorMessage ?? "Catalog unavailable.",
              );
            }
            setHasLoadedRemoteState(true);
            setHasLoadedRemoteCatalog(true);
          }
          throw error;
        } finally {
          if (identityGenerationRef.current === resetGeneration) {
            isChangingIdentityRef.current = false;
          }
        }
      },
    };
  }, [accountTransitionError, authUser, catalog, catalogLoadError, hasLoadedRemoteCatalog, hasLoadedRemoteState, persistenceStatus, state, stateOwnerId]);

  return <DemoStateContext.Provider value={value}>{children}</DemoStateContext.Provider>;
}

export function useDemoState() {
  const context = useContext(DemoStateContext);
  if (!context) throw new Error("useDemoState must be used inside DemoStateProvider");
  return context;
}
