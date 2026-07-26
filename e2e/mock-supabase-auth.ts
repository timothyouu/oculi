import type { Page } from "@playwright/test";

export const FAKE_AUTH_USER_ID = "9b1de552-0000-4000-8000-3f4b6e2a7c11";

function base64Url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function buildFakeSession({
  userId = FAKE_AUTH_USER_ID,
  isAnonymous = true,
}: { userId?: string; isAnonymous?: boolean } = {}) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresAt = nowSeconds + 3600;
  const user = {
    id: userId,
    aud: "authenticated",
    role: "authenticated",
    email: isAnonymous ? "" : "reviewer@example.com",
    phone: "",
    app_metadata: {},
    user_metadata: isAnonymous ? {} : { full_name: "Review Account" },
    identities: isAnonymous
      ? []
      : [
          {
            identity_id: `identity-${userId}`,
            id: userId,
            user_id: userId,
            identity_data: { sub: userId, email: "reviewer@example.com" },
            provider: "google",
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
    is_anonymous: isAnonymous,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const accessToken = [
    base64Url({ alg: "HS256", typ: "JWT" }),
    base64Url({ sub: userId, role: "authenticated", is_anonymous: isAnonymous, exp: expiresAt }),
    "playwright-fake-signature",
  ].join(".");

  return {
    access_token: accessToken,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: expiresAt,
    refresh_token: "playwright-fake-refresh-token",
    user,
  };
}

/** Resolves the app's anonymous-first auth bootstrap without a live local Supabase stack. */
export async function mockSupabaseAuth(
  page: Page,
  options: { failSignupAttempts?: number } = {},
) {
  let signupAttempts = 0;
  await page.route("**/auth/v1/**", async (route) => {
    const request = route.request();
    const url = request.url();
    const session = buildFakeSession();

    if (request.method() === "POST" && url.includes("/auth/v1/signup")) {
      signupAttempts += 1;
      if (signupAttempts <= (options.failSignupAttempts ?? 0)) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ message: "simulated auth bootstrap failure" }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(session) });
      return;
    }
    if (request.method() === "POST" && url.includes("/auth/v1/token")) {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(session) });
      return;
    }
    if (url.includes("/auth/v1/user")) {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(session.user) });
      return;
    }
    if (url.includes("/auth/v1/logout")) {
      await route.fulfill({ status: 204 });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
}
