import { describe, expect, it } from "vitest";
import {
  legacyPhotoCleanupPaths,
  legacyPhotoRewriteIsCommitted,
  storagePathFromProjectPhotoUrl,
} from "./legacy-photo-cache";

const ORIGIN = "https://project.supabase.co";
const BUCKET = "oculi-photos";
const TARGET = "legacy-moderation/upload-legacy.jpg";
const TARGET_URL = `${ORIGIN}/storage/v1/object/public/${BUCKET}/${TARGET}`;

describe("legacy photo cache rewrite helpers", () => {
  it("requires storage_path and the old-client image_url to transition together", () => {
    expect(
      legacyPhotoRewriteIsCommitted(
        { storage_path: TARGET, image_url: TARGET_URL, legacy_storage_path: "old/upload.jpg" },
        TARGET,
        TARGET_URL,
      ),
    ).toBe(true);
    expect(
      legacyPhotoRewriteIsCommitted(
        {
          storage_path: TARGET,
          image_url: `${ORIGIN}/storage/v1/object/public/${BUCKET}/old/upload.jpg`,
          legacy_storage_path: "old/upload.jpg",
        },
        TARGET,
        TARGET_URL,
      ),
    ).toBe(false);
  });

  it("keeps the journaled old path discoverable after the row points at the target", () => {
    expect(
      legacyPhotoCleanupPaths(
        { storage_path: TARGET, image_url: TARGET_URL, legacy_storage_path: "old/upload.jpg" },
        TARGET,
        BUCKET,
        ORIGIN,
      ),
    ).toEqual(["old/upload.jpg"]);
  });

  it("accepts only exact-project Storage URLs", () => {
    expect(storagePathFromProjectPhotoUrl(TARGET_URL, BUCKET, ORIGIN)).toBe(TARGET);
    expect(
      storagePathFromProjectPhotoUrl(
        `https://project.supabase.co.evil.example/storage/v1/object/public/${BUCKET}/${TARGET}`,
        BUCKET,
        ORIGIN,
      ),
    ).toBeNull();
  });
});
