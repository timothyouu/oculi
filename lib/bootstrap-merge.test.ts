import { describe, expect, it } from "vitest";
import {
  applyBootstrapState,
  buildBootstrapRelations,
  mergeBootstrapStates,
  preserveTouchedRelations,
  type DemoStateKey,
} from "./bootstrap-merge";
import type { UserRelations } from "./remote-state";
import { initialDemoState } from "./storage";
import type { DemoState } from "./types";

function stateWith(relations: Partial<UserRelations>): DemoState {
  return {
    ...initialDemoState,
    savedPlaceIds: [],
    followedUserIds: [],
    likedPhotoIds: [],
    viewedPhotoIds: [],
    ...relations,
  };
}

const merged: UserRelations = {
  savedPlaceIds: ["golden-gate-overlook"],
  followedUserIds: ["user-maya"],
  likedPhotoIds: ["photo-1"],
  viewedPhotoIds: ["photo-2"],
};

describe("applyBootstrapState", () => {
  it("takes the bootstrap-merged relations when the user touched nothing", () => {
    const result = applyBootstrapState(stateWith({}), stateWith({}), merged, new Set());
    expect(result.savedPlaceIds).toEqual(["golden-gate-overlook"]);
    expect(result.followedUserIds).toEqual(["user-maya"]);
    expect(result.likedPhotoIds).toEqual(["photo-1"]);
    expect(result.viewedPhotoIds).toEqual(["photo-2"]);
  });

  it("does not resurrect an unsave performed while bootstrap was in flight", () => {
    // The user unsaved golden-gate-overlook after the bootstrap fetch read it.
    const prev = stateWith({ savedPlaceIds: [] });
    const result = applyBootstrapState(prev, stateWith({}), merged, new Set<DemoStateKey>(["savedPlaceIds"]));
    expect(result.savedPlaceIds).toEqual([]);
    // Untouched relations still hydrate from the merge.
    expect(result.followedUserIds).toEqual(["user-maya"]);
  });

  it("keeps a save performed while bootstrap was in flight", () => {
    const prev = stateWith({ savedPlaceIds: ["coit-tower"] });
    const result = applyBootstrapState(prev, stateWith({}), merged, new Set<DemoStateKey>(["savedPlaceIds"]));
    expect(result.savedPlaceIds).toEqual(["coit-tower"]);
  });

  it("guards each relation independently", () => {
    const prev = stateWith({ likedPhotoIds: ["photo-9"], viewedPhotoIds: ["photo-8"] });
    const result = applyBootstrapState(
      prev,
      stateWith({}),
      merged,
      new Set<DemoStateKey>(["likedPhotoIds", "viewedPhotoIds"]),
    );
    expect(result.likedPhotoIds).toEqual(["photo-9"]);
    expect(result.viewedPhotoIds).toEqual(["photo-8"]);
    expect(result.savedPlaceIds).toEqual(["golden-gate-overlook"]);
    expect(result.followedUserIds).toEqual(["user-maya"]);
  });

  it("preserves profile edits and uploads made while bootstrap was in flight", () => {
    const uploadedPhoto = {
      id: "upload-live",
      placeId: "coit-tower",
      userId: "auth-user",
      imageUrl: "/upload.jpg",
      caption: "Live upload",
      locationLabel: "Coit Tower",
      tags: [],
      createdAt: "2026-07-19T00:00:00.000Z",
      likeCount: 0,
    };
    const prev: DemoState = {
      ...stateWith({}),
      uploadedPhotos: [uploadedPhoto],
      profile: { ...initialDemoState.profile, name: "Edited during bootstrap" },
    };
    const base: DemoState = {
      ...stateWith({}),
      uploadedPhotos: [],
      profile: { ...initialDemoState.profile },
    };

    const result = applyBootstrapState(
      prev,
      base,
      merged,
      new Set<DemoStateKey>(["uploadedPhotos", "profile"]),
    );

    expect(result.uploadedPhotos).toEqual([uploadedPhoto]);
    expect(result.profile.name).toBe("Edited during bootstrap");
  });

  it("preserves place-view and discovery activity made while bootstrap was in flight", () => {
    const prev: DemoState = {
      ...stateWith({}),
      viewedPlaceIds: ["twin-peaks"],
      placeViews: [{ placeId: "twin-peaks", viewedAt: "2026-07-19T00:00:00.000Z", viewCount: 1 }],
      lastViewedPlaceId: "twin-peaks",
      lastDiscoveryPlaceId: "twin-peaks",
      discoveryActiveIndex: 4,
    };

    const result = applyBootstrapState(
      prev,
      stateWith({}),
      merged,
      new Set<DemoStateKey>([
        "viewedPlaceIds",
        "placeViews",
        "lastViewedPlaceId",
        "lastDiscoveryPlaceId",
        "discoveryActiveIndex",
      ]),
    );

    expect(result.viewedPlaceIds).toEqual(["twin-peaks"]);
    expect(result.placeViews).toEqual(prev.placeViews);
    expect(result.lastViewedPlaceId).toBe("twin-peaks");
    expect(result.lastDiscoveryPlaceId).toBe("twin-peaks");
    expect(result.discoveryActiveIndex).toBe(4);
  });
});

describe("mergeBootstrapStates", () => {
  it("keeps an existing account's custom profile when a fresh browser has no activity", () => {
    const localState: DemoState = {
      ...stateWith({}),
      profile: { ...initialDemoState.profile },
      placeViews: [],
    };
    const ownedState: DemoState = {
      ...stateWith({}),
      profile: { ...initialDemoState.profile, name: "Remote account name" },
      placeViews: [],
    };

    const result = mergeBootstrapStates({
      localState,
      legacyRemote: { state: stateWith({}), rowExists: false },
      ownedRemote: { state: ownedState, rowExists: true },
    });

    expect(result.profile.name).toBe("Remote account name");
  });

  it("does not let defaults from an absent remote row erase a local profile", () => {
    const localState: DemoState = {
      ...stateWith({}),
      profile: { ...initialDemoState.profile, name: "Offline local name" },
      placeViews: [],
    };

    const result = mergeBootstrapStates({
      localState,
      legacyRemote: { state: stateWith({}), rowExists: false },
      ownedRemote: { state: stateWith({}), rowExists: false },
    });

    expect(result.profile.name).toBe("Offline local name");
  });
});

describe("bootstrap relation reconciliation", () => {
  const emptyRelations: UserRelations = {
    savedPlaceIds: [],
    followedUserIds: [],
    likedPhotoIds: [],
    viewedPhotoIds: [],
  };

  it("does not resurrect a removed demo default from a normalized remote fallback", () => {
    const localState = stateWith({
      savedPlaceIds: initialDemoState.savedPlaceIds.filter((id) => id !== "coit-tower"),
    });

    // A failed remote load may normalize to initialDemoState, but that
    // value is deliberately not an input to buildBootstrapRelations.
    const result = buildBootstrapRelations({
      localState,
      legacyBlobRelations: emptyRelations,
      ownedBlobRelations: emptyRelations,
      legacyTableRelations: emptyRelations,
      ownedTableRelations: emptyRelations,
    });

    expect(result.savedPlaceIds).not.toContain("coit-tower");
  });

  it("does not reinsert a stale relation that was removed during bootstrap", () => {
    const current = stateWith({ savedPlaceIds: [] });
    const stale = { ...emptyRelations, savedPlaceIds: ["marshall-beach"] };

    const result = preserveTouchedRelations(
      stale,
      current,
      new Set<DemoStateKey>(["savedPlaceIds"]),
    );

    expect(result.savedPlaceIds).toEqual([]);
  });
});
