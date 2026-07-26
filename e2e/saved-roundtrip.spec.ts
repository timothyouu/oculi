import { expect, type Page, test } from "@playwright/test";
import { FAKE_AUTH_USER_ID, mockSupabaseAuth } from "./mock-supabase-auth";

// Guards the save/unsave round-trip: saving a place must survive a reload
// and show up on /saved, and unsaving must survive a reload too. Persistence
// goes through localStorage + Supabase (`lib/demo-state.tsx`,
// `lib/remote-state.ts`) - this spec asserts the UI-visible round-trip
// rather than the storage internals directly.
//
// docs/demo-to-product-audit.md item 6 moved savedPlaceIds out of the
// `oculi_demo_states` whole-state blob into its own `saved_places` table
// (one row per (user, place), see 20260710000600_normalize_user_relations.sql)
// -- this mock now intercepts both tables: `oculi_demo_states` for the
// remaining scalar/session fields, and `saved_places` (insert/delete) as the
// real source of truth for the save toggle itself.

type DemoState = {
  followedUserIds: string[];
  likedPhotoIds: string[];
  viewedPhotoIds: string[];
  viewedPlaceIds: string[];
  placeViews: Array<{ placeId: string; viewedAt: string; viewCount: number }>;
  lastViewedPlaceId?: string;
  lastDiscoveryPlaceId?: string;
  discoveryActiveIndex: number;
  uploadedPhotos: unknown[];
};

function createInitialState(): DemoState {
  return {
    followedUserIds: ["user-maya", "user-eli"],
    likedPhotoIds: [],
    viewedPhotoIds: [],
    viewedPlaceIds: [],
    placeViews: [],
    lastViewedPlaceId: undefined,
    lastDiscoveryPlaceId: undefined,
    discoveryActiveIndex: 0,
    uploadedPhotos: [],
  };
}

async function mockSupabaseState(
  page: Page,
  options: { initialSavedPlaceIds?: string[]; failSavedDeletes?: boolean } = {},
) {
  await mockSupabaseAuth(page);
  let persistedState = createInitialState();
  let savedPlaceIds: string[] = [...(options.initialSavedPlaceIds ?? [])];
  let savedDeleteAttempts = 0;

  await page.route("**/rest/v1/oculi_demo_states**", async (route) => {
    const request = route.request();

    if (request.method() === "GET") {
      // The caller cannot read the old visitor-id row under owner RLS. This
      // intentionally makes loadRemoteDemoState normalize that failed read
      // to demo defaults, guarding against those fallback defaults being
      // mistaken for persisted relations during bootstrap.
      if (!request.url().includes(FAKE_AUTH_USER_ID)) {
        await route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ message: "row-level security" }),
        });
        return;
      }
      // Explicitly send empty legacy relation arrays alongside the scalar
      // state, even though `DemoState` no longer carries them (item 6) --
      // this simulates "an existing but empty legacy blob" so
      // `normalizeDemoState`'s Array.isArray check finds them and does not
      // fall back to the seeded demo defaults (which start with
      // "golden-gate-overlook" pre-saved). Real per-entity-table state
      // (the actual source of truth going forward) comes from the
      // `saved_places` mock below.
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: {
            ...persistedState,
            savedPlaceIds: [],
            likedPhotoIds: persistedState.likedPhotoIds,
            viewedPhotoIds: persistedState.viewedPhotoIds,
          },
        }),
      });
      return;
    }

    if (request.method() === "POST") {
      const body = JSON.parse(request.postData() ?? "{}") as { state: DemoState };
      persistedState = body.state;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify([body]),
      });
      return;
    }

    await route.fulfill({ status: 204 });
  });

  await page.route("**/rest/v1/saved_places**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (request.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(savedPlaceIds.map((placeId) => ({ place_id: placeId }))),
      });
      return;
    }

    if (request.method() === "POST") {
      const body = JSON.parse(request.postData() ?? "{}") as { place_id?: string };
      if (body.place_id && !savedPlaceIds.includes(body.place_id)) {
        savedPlaceIds = [...savedPlaceIds, body.place_id];
      }
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify([body]),
      });
      return;
    }

    if (request.method() === "DELETE") {
      savedDeleteAttempts += 1;
      if (options.failSavedDeletes) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ message: "simulated delete failure" }),
        });
        return;
      }
      const placeIdParam = url.searchParams.get("place_id");
      const placeId = placeIdParam?.replace(/^eq\./, "");
      if (placeId) savedPlaceIds = savedPlaceIds.filter((id) => id !== placeId);
      await route.fulfill({ status: 204 });
      return;
    }

    await route.fulfill({ status: 204 });
  });

  // The other three per-entity relation tables (item 6) and the real
  // saveCount RPC aren't exercised by this spec, but must still be
  // intercepted -- this suite runs against a Playwright webServer whose
  // NEXT_PUBLIC_SUPABASE_URL points at a non-existent local stack
  // (127.0.0.1:54321, see playwright.config.ts), so leaving them unmocked
  // means the client waits on real network calls to a host with nothing
  // listening, which stalls the whole bootstrap Promise.all instead of
  // failing fast and predictably.
  for (const table of ["followed_users", "liked_photos", "viewed_photos"]) {
    await page.route(`**/rest/v1/${table}**`, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
        return;
      }
      await route.fulfill({ status: 204 });
    });
  }

  await page.route("**/rest/v1/rpc/place_save_counts**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{ place_id: DEFAULT_PLACE_ID, save_count: 5 }]),
    });
  });

  // Real follower/like count RPCs (docs/demo-to-product-implementation.md
  // item 4), mirroring place_save_counts above.
  await page.route("**/rest/v1/rpc/user_follow_counts**", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });

  await page.route("**/rest/v1/rpc/user_following_counts**", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });

  await page.route("**/rest/v1/rpc/photo_like_counts**", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });

  await page.route("**/rest/v1/oculi_demo_catalog_items**", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });

  await page.route("**/rest/v1/photos**", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
      return;
    }
    await route.fulfill({ status: 204 });
  });

  return {
    getState: () => ({ ...persistedState, savedPlaceIds }),
    getSavedDeleteAttempts: () => savedDeleteAttempts,
  };
}

const PLACE_ID = "twin-peaks";
const PLACE_NAME = "Twin Peaks";
const DEFAULT_PLACE_ID = "golden-gate-overlook";
const DEFAULT_PLACE_NAME = "Golden Gate Bridge Overlook";

test("saving a place persists across reload and appears on /saved; unsaving persists too", async ({ page }) => {
  const supabase = await mockSupabaseState(page);

  await page.goto(`/places/${PLACE_ID}`);
  await expect(page.getByRole("heading", { name: PLACE_NAME })).toBeVisible();

  const bookmarkButton = page.getByRole("button", { name: "Bookmark", exact: true });
  await expect(bookmarkButton).toBeVisible();
  await bookmarkButton.click();
  await expect(page.getByRole("button", { name: "Bookmarked", exact: true })).toBeVisible();

  await expect.poll(() => supabase.getState().savedPlaceIds).toContain(PLACE_ID);

  // Reload the place page itself - the save must survive.
  await page.reload();
  await expect(page.getByRole("button", { name: "Bookmarked", exact: true })).toBeVisible();

  // And it must show up on /saved.
  await page.goto("/saved");
  await expect(page.getByRole("heading", { name: "Saved places" })).toBeVisible();
  await expect(page.getByRole("heading", { name: PLACE_NAME, level: 2 })).toBeVisible();

  // Reload /saved itself - still there.
  await page.reload();
  await expect(page.getByRole("heading", { name: PLACE_NAME, level: 2 })).toBeVisible();

  // Unsave from the /saved list. The bookmark button now opens a confirm
  // dialog (added 2026-07-12) rather than unsaving instantly, so Remove must
  // be confirmed before the place actually leaves saved.
  await page.getByRole("button", { name: `Remove ${PLACE_NAME} from saved places` }).click();
  const confirmDialog = page.getByRole("dialog", { name: `Remove ${PLACE_NAME} from saved?` });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect.poll(() => supabase.getState().savedPlaceIds).not.toContain(PLACE_ID);
  await expect(page.getByRole("heading", { name: PLACE_NAME, level: 2 })).toHaveCount(0);

  // Reload - it must stay gone.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Saved places" })).toBeVisible();
  await expect(page.getByRole("heading", { name: PLACE_NAME, level: 2 })).toHaveCount(0);
});

test("explicitly unsaving a demo-default place survives an RLS-blocked legacy fallback", async ({ page }) => {
  await mockSupabaseState(page);

  await page.goto(`/places/${DEFAULT_PLACE_ID}`);
  const bookmarkedButton = page.getByRole("button", { name: "Bookmarked", exact: true });
  await expect(bookmarkedButton).toBeVisible();
  await expect(page.getByText("5 saves", { exact: true })).toBeVisible();
  await bookmarkedButton.click();
  await expect(page.getByRole("button", { name: "Bookmark", exact: true })).toBeVisible();
  // This default was never a saved_places row for the viewer, so removing
  // it must not subtract from the five real rows owned by other users.
  await expect(page.getByText("5 saves", { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const value = window.localStorage.getItem("oculi:demo-state");
        return value ? (JSON.parse(value).savedPlaceIds as string[]) : [];
      }),
    )
    .not.toContain(DEFAULT_PLACE_ID);

  await page.reload();
  await expect(page.getByRole("heading", { name: DEFAULT_PLACE_NAME })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const value = window.localStorage.getItem("oculi:demo-state");
        return value ? (JSON.parse(value).savedPlaceIds as string[]) : [];
      }),
    )
    .not.toContain(DEFAULT_PLACE_ID);
  await expect(page.getByRole("button", { name: "Bookmark", exact: true })).toBeVisible();
});

test("a failed remote unsave retries and restores the last confirmed selection", async ({ page }) => {
  const supabase = await mockSupabaseState(page, {
    initialSavedPlaceIds: [PLACE_ID],
    failSavedDeletes: true,
  });

  await page.goto(`/places/${PLACE_ID}`);
  const bookmarkedButton = page.getByRole("button", { name: "Bookmarked", exact: true });
  await expect(bookmarkedButton).toBeVisible();
  await bookmarkedButton.click();
  await expect(page.getByRole("button", { name: "Bookmark", exact: true })).toBeVisible();

  await expect.poll(() => supabase.getSavedDeleteAttempts()).toBe(3);
  await expect(page.getByRole("button", { name: "Bookmarked", exact: true })).toBeVisible();
  await expect.poll(() => supabase.getState().savedPlaceIds).toContain(PLACE_ID);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const value = window.localStorage.getItem("oculi:demo-state");
        return value ? (JSON.parse(value).savedPlaceIds as string[]) : [];
      }),
    )
    .toContain(PLACE_ID);
});
