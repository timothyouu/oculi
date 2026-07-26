// One-time, explicitly confirmed rollout helper for migration 005.
//
// The sole pre-auth upload was written with cacheControl=31536000. Changing
// the bucket to private does not rewrite that object metadata, so copy it to
// a new deterministic path through the supported Storage API with a five-
// minute cache lifetime, point public.photos at the new path, then remove the
// old object. Migration 005 refuses to run until this succeeds.
//
// Required environment (this script never reads an env file):
//   NEXT_PUBLIC_SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//   OCULI_CONFIRM_LEGACY_CACHE_REWRITE=1

import { createClient } from "@supabase/supabase-js";
import {
  legacyPhotoCleanupPaths,
  legacyPhotoRewriteIsCommitted,
  storagePathFromProjectPhotoUrl,
  type LegacyPhotoCacheRow,
} from "../lib/legacy-photo-cache";

const LEGACY_PHOTO_ID = "upload-23ca4150-573b-4cf5-a02d-29ba4178a71a";
const PHOTO_BUCKET = "oculi-photos";
const TARGET_PREFIX = "legacy-moderation";
const MAX_CACHE_SECONDS = 300;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function extensionFromPath(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase();
  if (!extension || !/^(jpg|jpeg|png|webp|avif|heic|heif|gif)$/.test(extension)) {
    throw new Error(`Legacy object has an unsupported extension: ${path}`);
  }
  return extension;
}

function cacheMaxAge(header: string | null): number | null {
  const match = header?.match(/(?:^|,)\s*max-age=(\d+)/i);
  return match ? Number(match[1]) : null;
}

async function main() {
  if (process.env.OCULI_CONFIRM_LEGACY_CACHE_REWRITE !== "1") {
    throw new Error(
      "Refusing to mutate Storage. Set OCULI_CONFIRM_LEGACY_CACHE_REWRITE=1 after reviewing the target.",
    );
  }

  const projectUrl = requiredEnv("NEXT_PUBLIC_SUPABASE_URL").replace(/\/$/, "");
  const projectOrigin = new URL(projectUrl).origin;
  const serviceRoleKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY");
  const supabase = createClient(projectUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: row, error: rowError } = await supabase
    .from("photos")
    .select("id,storage_path,image_url,legacy_storage_path")
    .eq("id", LEGACY_PHOTO_ID)
    .maybeSingle<{ id: string } & LegacyPhotoCacheRow>();
  if (rowError) throw new Error(`Unable to read the legacy photo row: ${rowError.message}`);
  if (!row) {
    console.log("Legacy photo row is absent; no cache rewrite is needed.");
    return;
  }

  const oldPathFromUrl = storagePathFromProjectPhotoUrl(
    row.image_url,
    PHOTO_BUCKET,
    projectOrigin,
  );
  const knownPaths = Array.from(
    new Set(
      [row.storage_path, row.legacy_storage_path, oldPathFromUrl].filter(
        (path): path is string => Boolean(path),
      ),
    ),
  );
  const sourcePath = knownPaths[0];
  if (!sourcePath) throw new Error("Legacy photo row has no parseable Oculi Storage path.");
  const extension = extensionFromPath(sourcePath);
  const targetPath = `${TARGET_PREFIX}/${LEGACY_PHOTO_ID}.${extension}`;

  const oldPaths = knownPaths.filter((path) => path !== targetPath);
  if (oldPaths.length > 1) {
    throw new Error(
      "Legacy photo row names more than one old object. Refusing an ambiguous cleanup; inspect the row before retrying.",
    );
  }

  let workingRow: LegacyPhotoCacheRow = row;
  const journalPath = oldPaths[0] ?? null;
  if (journalPath && workingRow.legacy_storage_path !== journalPath) {
    const journalResult = await supabase
      .from("photos")
      .update({ legacy_storage_path: journalPath })
      .eq("id", LEGACY_PHOTO_ID)
      .select("storage_path,image_url,legacy_storage_path")
      .maybeSingle<LegacyPhotoCacheRow>();
    if (journalResult.data?.legacy_storage_path === journalPath) {
      workingRow = journalResult.data;
    } else {
      const verification = await supabase
        .from("photos")
        .select("storage_path,image_url,legacy_storage_path")
        .eq("id", LEGACY_PHOTO_ID)
        .maybeSingle<LegacyPhotoCacheRow>();
      if (verification.error || verification.data?.legacy_storage_path !== journalPath) {
        throw new Error(
          "Unable to confirm the legacy cleanup journal. No object was changed; both paths remain recoverable.",
        );
      }
      workingRow = verification.data;
    }
  }

  // Re-upload on every run, even when the row already names the target. That
  // repairs a prior partial attempt and reasserts the short cache metadata.
  let object: Blob | null = null;
  let lastDownloadError = "empty response";
  for (const candidate of Array.from(new Set([targetPath, ...knownPaths]))) {
    const download = await supabase.storage.from(PHOTO_BUCKET).download(candidate);
    if (download.data) {
      object = download.data;
      break;
    }
    if (download.error) lastDownloadError = download.error.message;
  }
  if (!object) throw new Error(`Unable to download the legacy object: ${lastDownloadError}`);

  const { error: uploadError } = await supabase.storage.from(PHOTO_BUCKET).upload(targetPath, object, {
    cacheControl: String(MAX_CACHE_SECONDS),
    contentType: object.type || undefined,
    upsert: true,
  });
  if (uploadError) throw new Error(`Unable to write the short-cache object: ${uploadError.message}`);

  const { data: publicData } = supabase.storage.from(PHOTO_BUCKET).getPublicUrl(targetPath);
  const verification = await fetch(publicData.publicUrl, { cache: "no-store" });
  if (!verification.ok) {
    throw new Error(`Short-cache object verification failed: HTTP ${verification.status}`);
  }
  await verification.body?.cancel();
  const maxAge = cacheMaxAge(verification.headers.get("cache-control"));
  if (maxAge === null || maxAge > MAX_CACHE_SECONDS) {
    throw new Error(
      `Short-cache object verification failed: Cache-Control=${JSON.stringify(verification.headers.get("cache-control"))}`,
    );
  }

  if (!legacyPhotoRewriteIsCommitted(workingRow, targetPath, publicData.publicUrl)) {
    // Move both columns together: old clients keep rendering a valid public
    // URL throughout phase 1, while the journal retains the prior path until
    // its object deletion is confirmed.
    const transition = await supabase
      .from("photos")
      .update({ storage_path: targetPath, image_url: publicData.publicUrl })
      .eq("id", LEGACY_PHOTO_ID)
      .select("storage_path,image_url,legacy_storage_path")
      .maybeSingle<LegacyPhotoCacheRow>();
    if (legacyPhotoRewriteIsCommitted(transition.data, targetPath, publicData.publicUrl)) {
      workingRow = transition.data as LegacyPhotoCacheRow;
    } else {
      // The update response may be lost after commit. Re-read before deciding;
      // never delete either object while database truth is ambiguous.
      const verification = await supabase
        .from("photos")
        .select("storage_path,image_url,legacy_storage_path")
        .eq("id", LEGACY_PHOTO_ID)
        .maybeSingle<LegacyPhotoCacheRow>();
      if (verification.error) {
        throw new Error(
          "Unable to confirm whether the legacy row transition committed. Both objects were retained; retry after connectivity recovers.",
        );
      }
      if (!legacyPhotoRewriteIsCommitted(verification.data, targetPath, publicData.publicUrl)) {
        throw new Error(
          `Unable to point the legacy photo row at the short-cache object: ${transition.error?.message ?? "no matching row"}. Both objects were retained.`,
        );
      }
      workingRow = verification.data as LegacyPhotoCacheRow;
    }
  }

  const cleanupPaths = legacyPhotoCleanupPaths(
    workingRow,
    targetPath,
    PHOTO_BUCKET,
    projectOrigin,
  );
  if (cleanupPaths.length) {
    const { error: removeError } = await supabase.storage.from(PHOTO_BUCKET).remove(cleanupPaths);
    if (removeError) throw new Error(`Unable to delete the long-cache legacy object: ${removeError.message}`);
  }

  if (workingRow.legacy_storage_path !== null) {
    const clearJournal = await supabase
      .from("photos")
      .update({ legacy_storage_path: null })
      .eq("id", LEGACY_PHOTO_ID)
      .eq("storage_path", targetPath)
      .select("storage_path,image_url,legacy_storage_path")
      .maybeSingle<LegacyPhotoCacheRow>();
    if (clearJournal.data?.legacy_storage_path !== null) {
      const verification = await supabase
        .from("photos")
        .select("storage_path,image_url,legacy_storage_path")
        .eq("id", LEGACY_PHOTO_ID)
        .maybeSingle<LegacyPhotoCacheRow>();
      if (verification.error || verification.data?.legacy_storage_path !== null) {
        throw new Error(
          "The old object was deleted, but the cleanup journal could not be cleared. Retry before migration 005.",
        );
      }
    }
  }

  console.log(
    `Legacy photo now uses ${targetPath}; verified Cache-Control max-age=${maxAge}.` +
      (cleanupPaths.length ? " The prior object was deleted and its journal cleared." : ""),
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
