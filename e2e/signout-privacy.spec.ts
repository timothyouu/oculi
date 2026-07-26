import { expect, type Page, test } from "@playwright/test";
import { buildFakeSession } from "./mock-supabase-auth";

const LINKED_USER_ID = "11111111-1111-4111-8111-111111111111";
const FRESH_ANON_ID = "22222222-2222-4222-8222-222222222222";
const REJECTED_CAPTION = "Private rejected review photo";

async function mockSignOutRace(page: Page, options: { failLogout?: boolean } = {}) {
  const linkedSession = buildFakeSession({ userId: LINKED_USER_ID, isAnonymous: false });
  const anonymousSession = buildFakeSession({ userId: FRESH_ANON_ID, isAnonymous: true });
  let signupCount = 0;
  let logoutCount = 0;
  let catalogRequestCount = 0;
  let photoRequestCount = 0;
  let releaseInitialCatalog!: () => void;
  const initialCatalogGate = new Promise<void>((resolve) => {
    releaseInitialCatalog = resolve;
  });

  await page.route("**/auth/v1/**", async (route) => {
    const request = route.request();
    const url = request.url();
    if (request.method() === "POST" && url.includes("/auth/v1/signup")) {
      signupCount += 1;
      const session = signupCount === 1 ? linkedSession : anonymousSession;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(session) });
      return;
    }
    if (request.method() === "POST" && url.includes("/auth/v1/token")) {
      const session = signupCount <= 1 ? linkedSession : anonymousSession;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(session) });
      return;
    }
    if (url.includes("/auth/v1/logout")) {
      logoutCount += 1;
      if (options.failLogout) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ message: "simulated logout failure" }),
        });
        return;
      }
      await route.fulfill({ status: 204 });
      return;
    }
    if (url.includes("/auth/v1/user")) {
      const session = signupCount <= 1 ? linkedSession : anonymousSession;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(session.user) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });

  await page.route("**/rest/v1/oculi_demo_states**", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: {
            savedPlaceIds: [],
            followedUserIds: [],
            likedPhotoIds: [],
            viewedPhotoIds: [],
            viewedPlaceIds: [],
            placeViews: [],
            discoveryActiveIndex: 0,
            uploadedPhotos: [],
          },
        }),
      });
      return;
    }
    await route.fulfill({ status: 204 });
  });

  for (const table of ["saved_places", "followed_users", "liked_photos", "viewed_photos"]) {
    await page.route(`**/rest/v1/${table}**`, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
        return;
      }
      await route.fulfill({ status: 204 });
    });
  }

  for (const rpc of ["place_save_counts", "user_follow_counts", "photo_like_counts"]) {
    await page.route(`**/rest/v1/rpc/${rpc}**`, async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    });
  }

  await page.route("**/rest/v1/oculi_demo_catalog_items**", async (route) => {
    catalogRequestCount += 1;
    if (catalogRequestCount === 1) await initialCatalogGate;
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });

  await page.route("**/rest/v1/photos**", async (route) => {
    photoRequestCount += 1;
    const rows =
      photoRequestCount === 1
        ? [
            {
              id: "upload-rejected-race",
              owner_id: LINKED_USER_ID,
              place_id: "golden-gate-overlook",
              caption: REJECTED_CAPTION,
              image_url:
                "https://upload.wikimedia.org/wikipedia/commons/thumb/c/c4/Baker_Beach_%28211203223%29.jpeg/960px-Baker_Beach_%28211203223%29.jpeg",
              tags: ["private"],
              shot_at_time_of_day: null,
              location_label: "Private review",
              like_count: 0,
              created_at: "2026-07-20T00:00:00.000Z",
              moderation_status: "rejected",
            },
          ]
        : [];
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(rows) });
  });

  return {
    getCatalogRequestCount: () => catalogRequestCount,
    getLogoutCount: () => logoutCount,
    getSignupCount: () => signupCount,
    releaseInitialCatalog,
  };
}

test("sign-out switches to a fresh anonymous profile with nothing saved, and ignores the old catalog response", async ({ page }) => {
  const harness = await mockSignOutRace(page);

  await page.goto(`/profile/${LINKED_USER_ID}`);
  const signOutButton = page.getByRole("button", { name: "Sign out" });
  await expect(signOutButton).toBeVisible();
  await expect.poll(() => harness.getCatalogRequestCount()).toBe(1);

  await signOutButton.click();
  await expect(signOutButton).toBeHidden();
  await expect.poll(() => harness.getSignupCount()).toBe(2);
  await expect.poll(() => harness.getLogoutCount()).toBe(1);
  await expect.poll(() => harness.getCatalogRequestCount()).toBe(2);
  await expect(page).toHaveURL(new RegExp(`/profile/${FRESH_ANON_ID}$`));
  await expect(page.getByText("Browsing anonymously.", { exact: false })).toBeVisible();

  harness.releaseInitialCatalog();
  await page.waitForTimeout(200);
  await expect(page.getByText(REJECTED_CAPTION)).toHaveCount(0);

  // The fresh anonymous profile starts with nothing saved. This used to
  // assert the four fabricated demo defaults were still present; that flavor
  // was removed (lib/storage.ts seeds no saves, and normalizeDemoState strips
  // the legacy DEFAULT_SAVED_PLACE_IDS out of any loaded blob), so the
  // stronger privacy assertion is that the list is genuinely empty -- no
  // durable rows, and nothing carried over from the signed-out identity.
  await page.goto("/saved");
  await expect(page.getByText("No bookmarked places yet.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Remove .+ from saved places$/ })).toHaveCount(0);
  for (const placeName of [
    "Coit Tower / Telegraph Hill",
    "Grace Cathedral",
    "Mission Murals",
    "Golden Gate Bridge Overlook",
  ]) {
    await expect(page.getByRole("button", { name: `Remove ${placeName} from saved places` })).toHaveCount(0);
  }
});

test("failed logout restores the linked session and never creates a second identity", async ({ page }) => {
  const harness = await mockSignOutRace(page, { failLogout: true });

  await page.goto(`/profile/${LINKED_USER_ID}`);
  const signOutButton = page.getByRole("button", { name: "Sign out" });
  await expect(signOutButton).toBeVisible();
  await expect(page.getByText("Review Account", { exact: true })).toBeVisible();
  await expect.poll(() => harness.getCatalogRequestCount()).toBe(1);

  await signOutButton.click();

  // A failed logout leaves the original Supabase session active. The app
  // must restore that same linked identity instead of creating/hydrating a
  // second anonymous account into the old profile shell.
  await expect(page).toHaveURL(new RegExp(`/profile/${LINKED_USER_ID}$`));
  await expect(signOutButton).toBeVisible();
  await expect(signOutButton).toBeEnabled();
  await expect(page.getByText("Review Account", { exact: true })).toBeVisible();
  await expect(page.getByText("reviewer@example.com", { exact: true })).toBeVisible();
  await expect.poll(() => harness.getLogoutCount()).toBe(1);
  await page.waitForTimeout(200);
  expect(harness.getSignupCount()).toBe(1);

  harness.releaseInitialCatalog();
  await page.waitForTimeout(200);
  await expect(page).toHaveURL(new RegExp(`/profile/${LINKED_USER_ID}$`));
  await expect(signOutButton).toBeVisible();
  await expect(page.getByText(/^Couldn't sign out:/)).toBeVisible();
});
