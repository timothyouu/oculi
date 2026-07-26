import { expect, type Page, test } from "@playwright/test";
import { mockSupabaseAuth } from "./mock-supabase-auth";

// Guards the Discover deck ("/") resume regression fixed 2026-07-09 (see
// CLAUDE.md): landing on a swiped-to card immediately marks it "viewed",
// which used to drop that exact card from the next queue rebuild and land
// the visitor on an unrelated place every reload. `lib/discovery-queue.ts`
// `buildResumableQueue` now always keeps the resume anchor in the rebuilt
// queue - this spec reproduces the original bug report end-to-end through
// the UI rather than just the unit-tested pure helper.

type DemoState = {
  savedPlaceIds: string[];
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
    savedPlaceIds: [],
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

async function mockSupabaseState(page: Page) {
  await mockSupabaseAuth(page);
  let persistedState = createInitialState();
  const upserts: Array<{ state: DemoState }> = [];

  await page.route("**/rest/v1/oculi_demo_states**", async (route) => {
    const request = route.request();

    if (request.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ state: persistedState }),
      });
      return;
    }

    if (request.method() === "POST") {
      const body = JSON.parse(request.postData() ?? "{}") as { state: DemoState };
      upserts.push(body);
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

  // The four per-entity relation tables (docs/demo-to-product-audit.md item
  // 6) and the real saveCount RPC aren't exercised by this spec's
  // assertions, but must still be intercepted -- this suite runs against a
  // Playwright webServer whose NEXT_PUBLIC_SUPABASE_URL points at a
  // non-existent local stack (127.0.0.1:54321, see playwright.config.ts), so
  // leaving them unmocked means the client waits on real network calls to a
  // host with nothing listening, which stalls the bootstrap Promise.all
  // instead of failing fast and predictably.
  for (const table of ["saved_places", "followed_users", "liked_photos", "viewed_photos"]) {
    await page.route(`**/rest/v1/${table}**`, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
        return;
      }
      await route.fulfill({ status: 204 });
    });
  }

  await page.route("**/rest/v1/rpc/place_save_counts**", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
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

  return { getState: () => persistedState, upserts };
}

async function dismissTutorialIfPresent(page: Page) {
  const gotIt = page.getByRole("button", { name: "Got it" });
  if (await gotIt.isVisible().catch(() => false)) {
    await gotIt.click();
  }
}

test("resumes the Discover deck on the exact same place across repeated reloads", async ({ page }) => {
  const supabase = await mockSupabaseState(page);

  await page.goto("/");
  await dismissTutorialIfPresent(page);

  const passButton = page.locator('button[aria-label^="Pass on "]');
  await expect(passButton).toBeVisible();

  // Advance past a couple of cards so we land on a specific, non-default place.
  await passButton.click();
  await expect(passButton).toBeVisible();
  await passButton.click();
  await expect(passButton).toBeVisible();

  const targetLabel = await passButton.getAttribute("aria-label");
  expect(targetLabel).toBeTruthy();

  // Wait for the debounced Supabase write (350ms in lib/demo-state.tsx) to
  // actually persist the resume anchor before reloading.
  await expect.poll(() => supabase.getState().lastDiscoveryPlaceId).toBeTruthy();

  await page.reload();
  await dismissTutorialIfPresent(page);

  await expect(page.locator('button[aria-label^="Pass on "]')).toHaveAttribute(
    "aria-label",
    targetLabel as string,
    { timeout: 10_000 },
  );

  // Reload a second time - the fix must hold even after landing on the
  // resumed card re-marks it "viewed" again.
  await page.reload();
  await dismissTutorialIfPresent(page);

  await expect(page.locator('button[aria-label^="Pass on "]')).toHaveAttribute(
    "aria-label",
    targetLabel as string,
    { timeout: 10_000 },
  );
});
