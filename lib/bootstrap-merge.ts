import { mergeDemoStates, unionPreserveOrder } from "./state-merge";
import type { RemoteDemoStateLoad, UserRelations } from "./remote-state";
import type { DemoState } from "./types";

export type DemoStateKey = keyof DemoState;

type BootstrapStateSources = {
  localState: DemoState;
  legacyRemote: RemoteDemoStateLoad;
  ownedRemote: RemoteDemoStateLoad;
};

/**
 * Merges scalar/session state during visitor -> auth bootstrap. Activity
 * fields still use mergeDemoStates' timestamp ordering, but profile has no
 * timestamp of its own. A row that demonstrably exists in the owner's state
 * table is therefore authoritative for profile on a new browser; an absent
 * row's normalized demo defaults are never allowed to replace local edits.
 * The current-mount touched-key guard in applyBootstrapState still wins over
 * this result.
 */
export function mergeBootstrapStates({
  localState,
  legacyRemote,
  ownedRemote,
}: BootstrapStateSources): DemoState {
  let merged = mergeDemoStates(localState, legacyRemote.state);
  if (legacyRemote.rowExists) merged = { ...merged, profile: legacyRemote.state.profile };

  merged = mergeDemoStates(merged, ownedRemote.state);
  if (ownedRemote.rowExists) merged = { ...merged, profile: ownedRemote.state.profile };
  return merged;
}

export function relationsFromState(state: DemoState): UserRelations {
  return {
    savedPlaceIds: state.savedPlaceIds,
    followedUserIds: state.followedUserIds,
    likedPhotoIds: state.likedPhotoIds,
    viewedPhotoIds: state.viewedPhotoIds,
  };
}

function unionAllRelations(sources: UserRelations[]): UserRelations {
  return sources.reduce<UserRelations>(
    (acc, next) => ({
      savedPlaceIds: unionPreserveOrder(acc.savedPlaceIds, next.savedPlaceIds),
      followedUserIds: unionPreserveOrder(acc.followedUserIds, next.followedUserIds),
      likedPhotoIds: unionPreserveOrder(acc.likedPhotoIds, next.likedPhotoIds),
      viewedPhotoIds: unionPreserveOrder(acc.viewedPhotoIds, next.viewedPhotoIds),
    }),
    { savedPlaceIds: [], followedUserIds: [], likedPhotoIds: [], viewedPhotoIds: [] },
  );
}

type BootstrapRelationSources = {
  localState: DemoState;
  legacyBlobRelations: UserRelations;
  ownedBlobRelations: UserRelations;
  legacyTableRelations: UserRelations;
  ownedTableRelations: UserRelations;
};

/**
 * Reconciles only relation sources that can prove they contain persisted
 * relation data. In particular, the normalized result of
 * `loadRemoteDemoState()` must never be passed here: a missing/RLS-blocked
 * state row normalizes to the demo defaults, and treating that fallback as
 * stored data resurrects a default save/follow that the visitor explicitly
 * removed.
 */
export function buildBootstrapRelations({
  localState,
  legacyBlobRelations,
  ownedBlobRelations,
  legacyTableRelations,
  ownedTableRelations,
}: BootstrapRelationSources): UserRelations {
  return unionAllRelations([
    relationsFromState(localState),
    legacyBlobRelations,
    ownedBlobRelations,
    legacyTableRelations,
    ownedTableRelations,
  ]);
}

/** Uses the live in-memory value for any relation touched after bootstrap began. */
export function preserveTouchedRelations(
  merged: UserRelations,
  current: DemoState,
  touched: ReadonlySet<DemoStateKey>,
): UserRelations {
  const currentRelations = relationsFromState(current);
  return {
    savedPlaceIds: touched.has("savedPlaceIds") ? currentRelations.savedPlaceIds : merged.savedPlaceIds,
    followedUserIds: touched.has("followedUserIds") ? currentRelations.followedUserIds : merged.followedUserIds,
    likedPhotoIds: touched.has("likedPhotoIds") ? currentRelations.likedPhotoIds : merged.likedPhotoIds,
    viewedPhotoIds: touched.has("viewedPhotoIds") ? currentRelations.viewedPhotoIds : merged.viewedPhotoIds,
  };
}

/**
 * Applies a resolved bootstrap hydration on top of whatever the user has
 * done since the page mounted. Bootstrap (lib/demo-state.tsx) fetches
 * remote state + relation tables asynchronously while the UI is already
 * interactive from localStorage. Any key touched during that window keeps
 * its current in-memory value; untouched keys hydrate from the resolved
 * remote/local merge.
 */
export function applyBootstrapState(
  prev: DemoState,
  base: DemoState,
  merged: UserRelations,
  touched: ReadonlySet<DemoStateKey>,
): DemoState {
  const next: DemoState = {
    ...base,
    savedPlaceIds: touched.has("savedPlaceIds") ? prev.savedPlaceIds : merged.savedPlaceIds,
    followedUserIds: touched.has("followedUserIds") ? prev.followedUserIds : merged.followedUserIds,
    likedPhotoIds: touched.has("likedPhotoIds") ? prev.likedPhotoIds : merged.likedPhotoIds,
    viewedPhotoIds: touched.has("viewedPhotoIds") ? prev.viewedPhotoIds : merged.viewedPhotoIds,
  };

  // Profile edits, uploads, and place/discovery activity are just as real as
  // relation toggles. Preserve every key the visitor touched while the
  // asynchronous bootstrap was in flight.
  touched.forEach((key) => {
    Object.assign(next, { [key]: prev[key] });
  });

  return next;
}
