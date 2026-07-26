import { expect, type Page, test } from "@playwright/test";
import { FAKE_AUTH_USER_ID, mockSupabaseAuth } from "./mock-supabase-auth";

// Uploads are attributed to the real viewer identity, never the fictional
// "user-guest" seed persona (docs/demo-to-product-implementation.md item 3).
// The auth endpoint is mocked so the upload path exercises the same real uid
// ownership contract as production rather than an unauthenticated fallback.
const SEED_PERSONA_ID = "user-guest";
const PHOTO_BUCKET = "oculi-photos";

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
  uploadedPhotos: Array<{
    id: string;
    placeId: string;
    userId: string;
    imageUrl: string;
    caption: string;
    locationLabel: string;
    metadataText?: string;
    shotAtTimeOfDay?: string;
    tags: string[];
    createdAt: string;
    likeCount: number;
  }>;
};

type SupabaseHarness = {
  getState: () => DemoState;
  upserts: Array<{ user_id: string; state: DemoState; updated_at: string }>;
  uploads: Array<{ url: string; method: string; body?: unknown }>;
  photoUpserts: Array<Record<string, unknown>>;
  photoRows: Array<{
    id: string;
    owner_id: string;
    place_id: string;
    caption: string;
    image_url: null;
    storage_path: string;
    tags: string[];
    shot_at_time_of_day: string | null;
    location_label: string;
    like_count: number;
    created_at: string;
    moderation_status: "pending";
  }>;
  releasePhotoInsert: () => void;
};

const pngBuffer = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
  "base64",
);

function createInitialState(): DemoState {
  return {
    savedPlaceIds: ["golden-gate-overlook", "baker-beach"],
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

async function mockSupabase(
  page: Page,
  options: {
    failSignupAttempts?: number;
    failPhotoInserts?: boolean;
    holdPhotoInsert?: boolean;
    loseFirstPhotoInsertResponse?: boolean;
  } = {},
): Promise<SupabaseHarness> {
  await mockSupabaseAuth(page, options);
  let persistedState = createInitialState();
  const upserts: SupabaseHarness["upserts"] = [];
  const uploads: SupabaseHarness["uploads"] = [];
  const photoUpserts: SupabaseHarness["photoUpserts"] = [];
  const photoRows: SupabaseHarness["photoRows"] = [];
  let photoInsertAttempt = 0;
  let releasePhotoInsert: () => void = () => undefined;
  const photoInsertGate = options.holdPhotoInsert
    ? new Promise<void>((resolve) => {
        releasePhotoInsert = resolve;
      })
    : null;

  await page.route("**/rest/v1/oculi_demo_states**", async (route) => {
    const request = route.request();

    if (request.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        // Deliberately omit uploads from the legacy whole-state blob. The
        // reload assertion must hydrate the upload from public.photos.
        body: JSON.stringify({ state: { ...persistedState, uploadedPhotos: [] } }),
      });
      return;
    }

    if (request.method() === "POST") {
      const body = JSON.parse(request.postData() ?? "{}") as SupabaseHarness["upserts"][number];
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

  await page.route("**/rest/v1/rpc/photo_like_counts**", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });

  await page.route("**/rest/v1/oculi_demo_catalog_items**", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });

  await page.route("**/rest/v1/photos**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      const idFilter = new URL(request.url()).searchParams.get("id");
      if (idFilter?.startsWith("eq.")) {
        const row = photoRows.find((item) => item.id === idFilter.slice(3));
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(row ? { id: row.id, storage_path: row.storage_path } : null),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(photoRows),
      });
      return;
    }
    if (request.method() === "POST") {
      photoInsertAttempt += 1;
      const body = JSON.parse(request.postData() ?? "{}") as Record<string, unknown>;
      photoUpserts.push(body);
      await photoInsertGate;
      if (options.failPhotoInserts) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ code: "XX000", message: "planted photo insert failure" }),
        });
        return;
      }
      const row: SupabaseHarness["photoRows"][number] = {
        id: String(body.id),
        owner_id: FAKE_AUTH_USER_ID,
        place_id: String(body.place_id),
        caption: String(body.caption ?? ""),
        image_url: null,
        storage_path: String(body.storage_path),
        tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
        shot_at_time_of_day:
          typeof body.shot_at_time_of_day === "string" ? body.shot_at_time_of_day : null,
        location_label: String(body.location_label ?? ""),
        like_count: 0,
        created_at: String(body.created_at),
        moderation_status: "pending",
      };
      const existingIndex = photoRows.findIndex((item) => item.id === row.id);
      if (existingIndex >= 0) {
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ code: "23505", message: "duplicate key value" }),
        });
        return;
      }
      photoRows.push(row);
      if (options.loseFirstPhotoInsertResponse && photoInsertAttempt === 1) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ code: "XX000", message: "response lost after commit" }),
        });
        return;
      }
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify([row]) });
      return;
    }
    if (request.method() === "PATCH") {
      const idFilter = new URL(request.url()).searchParams.get("id");
      const row = idFilter?.startsWith("eq.")
        ? photoRows.find((item) => item.id === idFilter.slice(3))
        : undefined;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(row ? { id: row.id, storage_path: row.storage_path } : null),
      });
      return;
    }
    await route.fulfill({ status: 204 });
  });

  await page.route("**/storage/v1/object**", async (route) => {
    const request = route.request();
    const url = request.url();

    if (request.method() === "GET" && url.includes(`/object/sign/${PHOTO_BUCKET}/`)) {
      await route.fulfill({
        status: 200,
        contentType: "image/png",
        body: pngBuffer,
      });
      return;
    }

    if (request.method() === "POST" && url.endsWith(`/object/sign/${PHOTO_BUCKET}`)) {
      const body = JSON.parse(request.postData() ?? "{}") as { paths?: string[] };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          (body.paths ?? []).map((path) => ({
            path,
            signedURL: `/object/sign/${PHOTO_BUCKET}/${path}?token=playwright-signed`,
          })),
        ),
      });
      return;
    }

    if (request.method() === "POST" && url.includes(`/object/sign/${PHOTO_BUCKET}/`)) {
      const path = url.split(`/object/sign/${PHOTO_BUCKET}/`).at(-1);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          signedURL: `/object/sign/${PHOTO_BUCKET}/${path}?token=playwright-signed`,
        }),
      });
      return;
    }

    const method = request.method();
    const body = method === "DELETE" ? JSON.parse(request.postData() ?? "{}") : undefined;
    uploads.push({ url, method, body });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: method === "DELETE"
        ? "[]"
        : JSON.stringify({ Key: url.split(`/object/${PHOTO_BUCKET}/`).at(-1) }),
    });
  });

  return {
    getState: () => persistedState,
    upserts,
    uploads,
    photoUpserts,
    photoRows,
    releasePhotoInsert,
  };
}

test("publishes an uploaded photo to public.photos and hydrates it from that table after reload", async ({ page }) => {
  const supabase = await mockSupabase(page);
  const caption = "Playwright bridge smoke test";

  await page.goto("/places/golden-gate-overlook");
  await expect(page.getByRole("heading", { name: "Golden Gate Bridge Overlook" })).toBeVisible();

  await page
    .getByLabel("Photos from Golden Gate Bridge Overlook")
    .getByRole("button", { name: "Add photo", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Add Photo" });
  await expect(dialog).toBeVisible();

  await dialog.locator('input[type="file"]').setInputFiles({
    name: "bridge-smoke-test.png",
    mimeType: "image/png",
    buffer: pngBuffer,
  });
  await expect(dialog.getByAltText("Selected upload preview")).toBeVisible();

  await dialog.getByLabel("Caption").fill(caption);
  await dialog.getByLabel("Best light").selectOption("Blue hour");
  await dialog.getByLabel("Camera detail").fill("70mm, f/5.6");
  await dialog.getByLabel("Tags").fill("bridge, smoke-test, blue hour");
  await dialog.getByRole("button", { name: "Publish photo" }).click();

  await expect(dialog).toBeHidden();
  await expect(page.getByAltText(caption).first()).toBeVisible();

  const localPhoto = await page.evaluate((photoCaption) => {
    const stored = window.localStorage.getItem("oculi:demo-state");
    const parsed = stored ? JSON.parse(stored) : null;
    return parsed?.uploadedPhotos?.find((photo: { caption: string }) => photo.caption === photoCaption);
  }, caption);
  expect(localPhoto).toMatchObject({
      placeId: "golden-gate-overlook",
      userId: FAKE_AUTH_USER_ID,
      metadataText: "70mm, f/5.6",
      shotAtTimeOfDay: "Blue hour",
      tags: ["bridge", "smoke-test", "blue hour"],
      likeCount: 0,
  });

  expect(localPhoto.userId).not.toBe(SEED_PERSONA_ID);
  expect(localPhoto.imageUrl).toContain(`/storage/v1/object/sign/${PHOTO_BUCKET}/${FAKE_AUTH_USER_ID}/upload-`);
  expect(supabase.getState().uploadedPhotos).toEqual([]);
  expect(supabase.uploads).toHaveLength(1);
  await expect.poll(() => supabase.photoRows.find((photo) => photo.caption === caption)).toMatchObject({
    owner_id: FAKE_AUTH_USER_ID,
    place_id: "golden-gate-overlook",
    moderation_status: "pending",
    storage_path: expect.stringMatching(new RegExp(`^${FAKE_AUTH_USER_ID}/upload-.*\\.png$`)),
  });
  expect(supabase.photoUpserts).toHaveLength(1);
  expect(supabase.photoUpserts[0]).not.toHaveProperty("owner_id");
  expect(supabase.photoUpserts[0]).not.toHaveProperty("moderation_status");
  expect(supabase.photoUpserts[0]).not.toHaveProperty("like_count");
  expect(supabase.photoUpserts[0]).not.toHaveProperty("image_url");

  // Remove both local fallback sources: the mocked state-row GET always
  // omits uploads, and localStorage is cleared. The next render can only
  // come from the mocked public.photos GET + refreshed signed URL.
  await page.evaluate(() => window.localStorage.removeItem("oculi:demo-state"));
  await page.reload();
  await expect(page.getByAltText(caption)).toBeVisible();

  // The uploader's own profile lives at their real id and shows their
  // upload; the display profile still defaults to the John Doe template.
  await page.goto(`/profile/${FAKE_AUTH_USER_ID}`);
  await expect(page.getByRole("heading", { name: "John Doe" })).toBeVisible();
  await expect(page.getByAltText(caption)).toBeVisible();
});

test("adopts a recovered auth session before attributing a later upload", async ({ page }) => {
  const supabase = await mockSupabase(page, { failSignupAttempts: 1 });
  const caption = "Recovered auth identity upload";

  await page.goto("/places/golden-gate-overlook");
  await expect(page.getByRole("heading", { name: "Golden Gate Bridge Overlook" })).toBeVisible();
  await page
    .getByLabel("Photos from Golden Gate Bridge Overlook")
    .getByRole("button", { name: "Add photo", exact: true })
    .click();

  const dialog = page.getByRole("dialog", { name: "Add Photo" });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "recovered-auth.png",
    mimeType: "image/png",
    buffer: pngBuffer,
  });
  await dialog.getByLabel("Caption").fill(caption);
  await dialog.getByRole("button", { name: "Publish photo" }).click();

  await expect.poll(() => supabase.photoRows.find((photo) => photo.caption === caption)).toMatchObject({
    owner_id: FAKE_AUTH_USER_ID,
    storage_path: expect.stringMatching(new RegExp(`^${FAKE_AUTH_USER_ID}/upload-.*\\.png$`)),
  });
  expect(supabase.uploads.some((upload) => upload.url.includes(`/${FAKE_AUTH_USER_ID}/upload-`))).toBe(true);
  expect(supabase.photoUpserts.at(-1)?.storage_path).toMatch(
    new RegExp(`^${FAKE_AUTH_USER_ID}/upload-.*\\.png$`),
  );
  await page.goto(`/profile/${FAKE_AUTH_USER_ID}`);
  await expect(page.getByRole("heading", { name: "John Doe" })).toBeVisible();
  await expect(page.getByAltText(caption)).toBeVisible();
});

test("keeps the publish action disabled until a photo and caption are provided", async ({ page }) => {
  const supabase = await mockSupabase(page);

  await page.goto("/places/golden-gate-overlook");
  await page
    .getByLabel("Photos from Golden Gate Bridge Overlook")
    .getByRole("button", { name: "Add photo", exact: true })
    .click();

  const dialog = page.getByRole("dialog", { name: "Add Photo" });
  const publishButton = dialog.getByRole("button", { name: "Publish photo" });
  await expect(publishButton).toBeDisabled();

  await dialog.getByLabel("Caption").fill("Caption without an image");
  await expect(publishButton).toBeDisabled();

  await dialog.getByLabel("Caption").fill("");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "missing-caption.png",
    mimeType: "image/png",
    buffer: pngBuffer,
  });
  await expect(dialog.getByAltText("Selected upload preview")).toBeVisible();
  await expect(publishButton).toBeDisabled();

  expect(supabase.uploads).toHaveLength(0);
  expect(supabase.getState().uploadedPhotos).toEqual([]);
});

test("keeps the upload form open and cleans up Storage when the photo row fails", async ({ page }) => {
  const supabase = await mockSupabase(page, {
    failPhotoInserts: true,
    holdPhotoInsert: true,
  });

  await page.goto("/places/golden-gate-overlook");
  await page
    .getByLabel("Photos from Golden Gate Bridge Overlook")
    .getByRole("button", { name: "Add photo", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Add Photo" });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "failed-row.png",
    mimeType: "image/png",
    buffer: pngBuffer,
  });
  await dialog.getByLabel("Caption").fill("Failed row stays editable");
  await dialog.getByRole("button", { name: "Publish photo" }).click();

  // Keep the mocked row insert pending long enough to verify that every
  // modal exit is locked while the Storage object is awaiting its DB row.
  await expect(dialog.locator("form")).toHaveAttribute("aria-busy", "true");
  await expect(dialog.getByRole("button", { name: "Publishing…" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Close upload modal" })).toBeDisabled();
  await expect
    .poll(() => supabase.uploads.filter((request) => request.method === "POST").length)
    .toBe(1);
  expect(supabase.uploads.filter((request) => request.method === "DELETE")).toHaveLength(0);

  supabase.releasePhotoInsert();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("alert")).toContainText("planted photo insert failure");
  await expect(dialog.locator("form")).toHaveAttribute("aria-busy", "false");
  await expect(dialog.getByLabel("Caption")).toHaveValue("Failed row stays editable");
  await expect(dialog.getByAltText("Selected upload preview")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Publish photo" })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Close upload modal" })).toBeEnabled();
  await expect.poll(() => supabase.uploads.some((request) => request.method === "DELETE")).toBe(true);

  const uploadRequest = supabase.uploads.find((request) => request.method === "POST");
  const cleanupRequests = supabase.uploads.filter((request) => request.method === "DELETE");
  expect(cleanupRequests).toHaveLength(1);
  const cleanupRequest = cleanupRequests[0];
  const uploadedPath = uploadRequest?.url.split(`/object/${PHOTO_BUCKET}/`).at(-1);
  expect(uploadedPath).toMatch(new RegExp(`^${FAKE_AUTH_USER_ID}/upload-.*\\.png$`));
  expect(cleanupRequest.url).toContain(`/storage/v1/object/${PHOTO_BUCKET}`);
  expect(cleanupRequest?.body).toEqual({ prefixes: [uploadedPath] });
  // The canonical insert retries once because a transport-level failure may
  // have committed despite losing its response; the follow-up GET proves
  // neither attempt landed before Storage cleanup is allowed.
  expect(supabase.photoUpserts).toHaveLength(2);
  expect(supabase.photoRows).toEqual([]);

  const localCaptions = await page.evaluate(() => {
    const stored = window.localStorage.getItem("oculi:demo-state");
    return stored ? JSON.parse(stored).uploadedPhotos.map((photo: { caption: string }) => photo.caption) : [];
  });
  expect(localCaptions).not.toContain("Failed row stays editable");
});

test("reconciles an upload whose photo-row response was lost after commit", async ({ page }) => {
  const supabase = await mockSupabase(page, { loseFirstPhotoInsertResponse: true });
  const caption = "Committed despite a lost response";

  await page.goto("/places/golden-gate-overlook");
  await page
    .getByLabel("Photos from Golden Gate Bridge Overlook")
    .getByRole("button", { name: "Add photo", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Add Photo" });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "ambiguous-row.png",
    mimeType: "image/png",
    buffer: pngBuffer,
  });
  await dialog.getByLabel("Caption").fill(caption);
  await dialog.getByRole("button", { name: "Publish photo" }).click();

  await expect(dialog).toBeHidden();
  await expect(page.getByAltText(caption).first()).toBeVisible();
  expect(supabase.photoUpserts).toHaveLength(2);
  expect(supabase.photoRows).toHaveLength(1);
  expect(supabase.uploads.filter((request) => request.method === "DELETE")).toHaveLength(0);
});
