export type LegacyPhotoCacheRow = {
  storage_path: string | null;
  image_url: string | null;
  legacy_storage_path: string | null;
};

/** Parse only an exact Storage object URL from the configured project. */
export function storagePathFromProjectPhotoUrl(
  value: unknown,
  bucket: string,
  projectOrigin: string,
): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.origin !== projectOrigin) return null;
    const markers = [
      `/storage/v1/object/public/${bucket}/`,
      `/storage/v1/object/sign/${bucket}/`,
    ];
    const marker = markers.find((candidate) => url.pathname.includes(candidate));
    if (!marker) return null;
    const encodedPath = url.pathname.slice(url.pathname.indexOf(marker) + marker.length);
    return encodedPath ? decodeURIComponent(encodedPath) : null;
  } catch {
    return null;
  }
}

/** Both columns must move together before the old public object is deleted. */
export function legacyPhotoRewriteIsCommitted(
  row: LegacyPhotoCacheRow | null | undefined,
  targetPath: string,
  targetPublicUrl: string,
): boolean {
  return row?.storage_path === targetPath && row.image_url === targetPublicUrl;
}

/**
 * Every non-target path still named by the transition row must remain in the
 * journal until deletion succeeds. This makes retries recoverable after a
 * lost database response or a failed Storage delete.
 */
export function legacyPhotoCleanupPaths(
  row: LegacyPhotoCacheRow,
  targetPath: string,
  bucket: string,
  projectOrigin: string,
): string[] {
  const fromUrl = storagePathFromProjectPhotoUrl(row.image_url, bucket, projectOrigin);
  return Array.from(
    new Set([row.legacy_storage_path, row.storage_path, fromUrl].filter(
      (path): path is string => Boolean(path) && path !== targetPath,
    )),
  );
}
