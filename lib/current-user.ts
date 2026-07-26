import type { EditableProfile, Photo, User } from "./types";

export const DELETED_PHOTO_OWNER_ID = "user-deleted";
export const LEGACY_GUEST_UPLOAD_ID = "upload-23ca4150-573b-4cf5-a02d-29ba4178a71a";

export function publicPhotoOwnerId(photoId: string, ownerId: unknown, seedGuestId: string): string {
  if (typeof ownerId === "string" && ownerId) return ownerId;
  return photoId === LEGACY_GUEST_UPLOAD_ID ? seedGuestId : DELETED_PHOTO_OWNER_ID;
}

/**
 * Builds the current viewer's display `User` record
 * (docs/demo-to-product-implementation.md item 3: retiring the fictional
 * `user-guest` persona as "you"). The viewer's *id* must always be the
 * real, resolved identity (`viewerId` -- either a Supabase auth uid or the
 * pre-auth visitor id fallback), never the fictional seed persona's id.
 * Only the *display* fields (name/avatar/bio/homeArea/etc.) default to the
 * seed persona's template (`seedTemplate`) -- the anonymous visitor's
 * default, editable display profile -- and are overridden by anything the
 * visitor has actually edited (`profile`).
 */
export function buildCurrentUser(
  seedTemplate: User,
  viewerId: string,
  profile: EditableProfile,
  counts: Pick<User, "followerCount" | "followingCount"> = { followerCount: 0, followingCount: 0 },
): User {
  return { ...seedTemplate, ...profile, ...counts, id: viewerId };
}

function placeholderUser(userId: string): User {
  if (userId === DELETED_PHOTO_OWNER_ID) {
    return {
      id: userId,
      name: "Deleted account",
      username: "@deleted",
      avatarUrl: "/generated/default-avatar.svg",
      bio: "This photographer's account is no longer available.",
      homeArea: "Oculi community",
      followerCount: 0,
      followingCount: 0,
    };
  }

  const shortId = userId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase() || "member";
  return {
    id: userId,
    name: "Oculi photographer",
    username: `@photographer-${shortId}`,
    avatarUrl: "/generated/default-avatar.svg",
    bio: "A photographer sharing public places on Oculi.",
    homeArea: "Oculi community",
    followerCount: 0,
    followingCount: 0,
  };
}

/**
 * Real uploads are keyed by auth uid, while the seed catalog only contains
 * fictional demo personas. Add a privacy-safe public placeholder for any
 * upload owner/follow target without a catalog profile so other visitors do
 * not silently lose that person's photos or profile route.
 */
export function ensurePublicUsers(
  users: User[],
  photos: Pick<Photo, "userId">[],
): User[] {
  const visible = [...users];
  const knownIds = new Set(users.map((user) => user.id));
  // Only a catalog profile or an actually visible photo makes another user
  // public. Aggregate relation keys are deliberately excluded: relation
  // tables are private, and accepting arbitrary follow targets here would
  // turn private/auth-only UUIDs into discoverable placeholder profiles.
  const candidateIds = photos.map((photo) => photo.userId);
  candidateIds.forEach((userId) => {
    if (!userId || knownIds.has(userId)) return;
    knownIds.add(userId);
    visible.push(placeholderUser(userId));
  });
  return visible;
}

/**
 * Builds the full "visible users" list: every catalog user, with the real
 * viewer's own record present under their real id. Seed/starter content
 * still authored by the fictional persona (e.g. lib/storage.ts's
 * `starterUploadedPhotos`) keeps that persona as a distinct, separate list
 * entry -- so the fictional seed user is filtered out only if its id
 * happens to collide with the viewer's real id (which only happens during
 * the brief pre-auth-bootstrap window where `viewerId` is still the
 * placeholder value), never unconditionally.
 */
export function buildVisibleUsers(users: User[], viewerId: string, currentUser: User): User[] {
  return [...users.filter((user) => user.id !== viewerId), currentUser];
}
