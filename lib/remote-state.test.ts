import { describe, expect, it } from "vitest";
import {
  isMissingStoragePathColumn,
  photoUploadExtension,
  storagePathFromPhotoUrl,
} from "./remote-state";

describe("storagePathFromPhotoUrl", () => {
  it("extracts bucket-relative paths from public and signed Storage URLs", () => {
    const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://photos-project.supabase.co";

    try {
      expect(
        storagePathFromPhotoUrl(
          "https://photos-project.supabase.co/storage/v1/object/public/oculi-photos/user-1/upload-a.jpg",
        ),
      ).toBe("user-1/upload-a.jpg");
      expect(
        storagePathFromPhotoUrl(
          "https://photos-project.supabase.co/storage/v1/object/sign/oculi-photos/user-1/upload-a.jpg?token=fake",
        ),
      ).toBe("user-1/upload-a.jpg");
    } finally {
      if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
    }
  });

  it("leaves other hosts, deceptive hosts, and malformed URLs alone", () => {
    const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://photos-project.supabase.co";

    try {
      expect(storagePathFromPhotoUrl("https://upload.wikimedia.org/photo.jpg")).toBeNull();
      expect(
        storagePathFromPhotoUrl(
          "https://photos-project.supabase.co.evil.example/storage/v1/object/sign/oculi-photos/user-1/upload-a.jpg",
        ),
      ).toBeNull();
      expect(storagePathFromPhotoUrl("not a URL")).toBeNull();
    } finally {
      if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
    }
  });
});

describe("isMissingStoragePathColumn", () => {
  it("recognizes only actual rollout schema-cache or undefined-column errors", () => {
    expect(
      isMissingStoragePathColumn({
        code: "42703",
        message: 'column "storage_path" does not exist',
      }),
    ).toBe(true);
    expect(
      isMissingStoragePathColumn({ code: "42703", message: 'column "other_field" does not exist' }),
    ).toBe(false);
    expect(
      isMissingStoragePathColumn({
        code: "PGRST204",
        message: "Could not find the 'storage_path' column of 'photos' in the schema cache",
      }),
    ).toBe(true);
    expect(
      isMissingStoragePathColumn({
        code: "23514",
        message: 'new row violates check constraint "photos_storage_path_shape"',
      }),
    ).toBe(false);
    expect(
      isMissingStoragePathColumn({ code: "42501", message: "storage_path is not writable" }),
    ).toBe(false);
  });
});

describe("photoUploadExtension", () => {
  it("derives the object extension from the allowlisted MIME type", () => {
    expect(photoUploadExtension("image/jpeg", 1024)).toBe("jpg");
    expect(photoUploadExtension("IMAGE/PNG", 1024)).toBe("png");
    expect(photoUploadExtension("image/heic", 10 * 1024 * 1024)).toBe("heic");
  });

  it("rejects unsupported content types and files larger than 10 MB", () => {
    expect(() => photoUploadExtension("image/svg+xml", 1024)).toThrow(/JPEG, PNG/);
    expect(() => photoUploadExtension("image/png", 10 * 1024 * 1024 + 1)).toThrow(/10 MB/);
  });
});
