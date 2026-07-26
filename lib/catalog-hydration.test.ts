import { describe, expect, it } from "vitest";
import {
  adjustPhotoLikeCount,
  adjustPlaceSaveCount,
  adjustUserFollowerCount,
  mergeVisiblePhotos,
  overlayFollowerCounts,
  overlayLikeCounts,
  overlaySaveCounts,
  resolveCatalogKind,
} from "./catalog-hydration";

describe("resolveCatalogKind", () => {
  const seed = ["seed-a", "seed-b"];

  it("falls back to seed when the fetch errored", () => {
    expect(resolveCatalogKind(seed, { items: [], error: true })).toEqual(seed);
    expect(resolveCatalogKind(seed, { items: ["remote-a"], error: true })).toEqual(seed);
  });

  it("falls back to seed on an empty-but-successful fetch when the seed is non-empty", () => {
    expect(resolveCatalogKind(seed, { items: [], error: false })).toEqual(seed);
  });

  it("uses the remote rows outright (no merge) when the fetch returns non-empty rows", () => {
    const remote = ["remote-a", "remote-b", "remote-c"];
    expect(resolveCatalogKind(seed, { items: remote, error: false })).toEqual(remote);
  });

  it("does not fall back when both seed and remote are legitimately empty", () => {
    expect(resolveCatalogKind<string>([], { items: [], error: false })).toEqual([]);
  });
});

describe("overlaySaveCounts", () => {
  it("replaces saveCount with the real count, defaulting to 0", () => {
    const places = [
      { id: "a", saveCount: 641 },
      { id: "b", saveCount: 0 },
    ];
    const result = overlaySaveCounts(places, { a: 3 });
    expect(result).toEqual([
      { id: "a", saveCount: 3 },
      { id: "b", saveCount: 0 },
    ]);
  });
});

describe("overlayFollowerCounts", () => {
  it("replaces followerCount with the real count, defaulting to 0", () => {
    const users = [{ id: "user-maya", followerCount: 1510 }];
    expect(overlayFollowerCounts(users, {})).toEqual([{ id: "user-maya", followerCount: 0 }]);
    expect(overlayFollowerCounts(users, { "user-maya": 2 })).toEqual([{ id: "user-maya", followerCount: 2 }]);
  });
});

describe("overlayLikeCounts", () => {
  it("replaces likeCount with the real count, defaulting to 0", () => {
    const photos = [{ id: "photo-1", likeCount: 72 }];
    expect(overlayLikeCounts(photos, {})).toEqual([{ id: "photo-1", likeCount: 0 }]);
    expect(overlayLikeCounts(photos, { "photo-1": 5 })).toEqual([{ id: "photo-1", likeCount: 5 }]);
  });
});

describe("optimistic aggregate adjustments", () => {
  it("increments and decrements real counts without going below zero", () => {
    expect(adjustPlaceSaveCount([{ id: "p", saveCount: 2 }], "p", -1)[0].saveCount).toBe(1);
    expect(adjustUserFollowerCount([{ id: "u", followerCount: 0 }], "u", -1)[0].followerCount).toBe(0);
    expect(adjustPhotoLikeCount([{ id: "f", likeCount: 4 }], "f", 1)[0].likeCount).toBe(5);
  });
});

describe("mergeVisiblePhotos", () => {
  const base = {
    placeId: "place",
    imageUrl: "/photo.jpg",
    caption: "",
    locationLabel: "Place",
    tags: [],
  };

  it("lets the aggregate-enriched catalog row win a duplicate local upload", () => {
    const local = { ...base, id: "upload-1", userId: "viewer", createdAt: "2026-07-18", likeCount: 0 };
    const catalog = { ...local, likeCount: 7 };

    expect(mergeVisiblePhotos([local], [catalog], "viewer", "user-guest")[0].likeCount).toBe(7);
  });

  it("keeps own optimistic and starter photos but drops stale uploads from another identity", () => {
    const own = { ...base, id: "own", userId: "viewer", createdAt: "2026-07-19", likeCount: 0 };
    const starter = { ...base, id: "starter", userId: "user-guest", createdAt: "2026-07-18", likeCount: 0 };
    const stale = { ...base, id: "stale", userId: "old-owner", createdAt: "2026-07-20", likeCount: 0 };

    expect(mergeVisiblePhotos([own, starter, stale], [], "viewer", "user-guest").map((photo) => photo.id)).toEqual([
      "own",
      "starter",
    ]);
  });
});
