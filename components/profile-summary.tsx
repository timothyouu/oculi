"use client";

import { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { Bookmark, Check, Grid2X2, Heart, MapPin, X } from "lucide-react";
import { useDemoState } from "@/lib/demo-state";
import { attributionForPhoto, attributionLabel, isOptimizerAllowedSrc } from "@/lib/image-attribution";
import { formatPlaceLocation } from "@/lib/location-labels";
import type { EditableProfile } from "@/lib/types";
import type { Photo, Place, User } from "../lib/types";

type ProfileSummaryProps = {
  user: User;
  photos?: Photo[];
  savedPlaces?: Place[];
  isCurrentUser?: boolean;
  isFollowed?: boolean;
  onToggleFollow?: (userId: string) => void;
  onOpenPlace?: (placeId: string) => void;
};

function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(" ");
}

export function ProfileSummary({
  user,
  photos = [],
  savedPlaces = [],
  isCurrentUser = false,
  isFollowed = false,
  onToggleFollow,
  onOpenPlace,
}: ProfileSummaryProps) {
  const router = useRouter();
  const {
    accountTransitionError,
    areas,
    photos: allPhotos,
    places,
    state,
    updateProfile,
    authUser,
    signInWithGoogle,
    signOutOfAccount,
  } = useDemoState();
  const [activeTab, setActiveTab] = useState<"Photos" | "Saved">("Photos");
  const [status, setStatus] = useState("");
  const [editOpen, setEditOpen] = useState(false);
  const [selectedPhotoId, setSelectedPhotoId] = useState<string | null>(null);
  const [accountStatus, setAccountStatus] = useState("");
  const [accountBusy, setAccountBusy] = useState(false);
  const favoriteTags = useMemo(() => {
    if (isCurrentUser) return state.profile.favoriteTags;

    const counts = new Map<string, number>();
    allPhotos
      .filter((photo) => photo.userId === user.id)
      .forEach((photo) => photo.tags.forEach((tag) => counts.set(tag, (counts.get(tag) ?? 0) + 1)));
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([tag]) => tag)
      .slice(0, 4);
  }, [allPhotos, isCurrentUser, state.profile.favoriteTags, user.id]);
  const availableTags = useMemo(() => {
    const tags = new Set<string>();
    places.forEach((place) => place.tags.forEach((tag) => tags.add(tag.toLowerCase())));
    allPhotos.forEach((photo) => photo.tags.forEach((tag) => tags.add(tag.toLowerCase())));
    return Array.from(tags).sort((a, b) => a.localeCompare(b));
  }, [allPhotos, places]);
  const placesById = useMemo(() => new Map(places.map((place) => [place.id, place])), [places]);
  const sortedPhotos = useMemo(
    () => [...photos].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    [photos],
  );
  const selectedPhoto = useMemo(
    () => sortedPhotos.find((photo) => photo.id === selectedPhotoId) ?? null,
    [selectedPhotoId, sortedPhotos],
  );

  useEffect(() => {
    if (!selectedPhotoId) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectedPhotoId(null);
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [selectedPhotoId]);

  return (
    <section className="space-y-8">
      <div className="rounded-[10px] border border-[var(--line)] bg-[var(--paper-strong)] p-8 shadow-[0_16px_42px_rgba(39,34,27,0.08)]">
        <div className="grid gap-10 lg:grid-cols-[260px_minmax(0,1fr)_170px]">
          <div className="space-y-6">
            {/* Avatar URLs are user-editable (see EditProfile below), so run unoptimized for hosts outside the allowlist. */}
            <Image
              src={user.avatarUrl}
              alt=""
              width={208}
              height={208}
              unoptimized={!isOptimizerAllowedSrc(user.avatarUrl)}
              className="size-52 rounded-full bg-zinc-200 object-cover shadow-sm max-sm:size-32"
            />
            <FavoriteTags tags={favoriteTags} />
          </div>
          <div className="space-y-5">
            <div>
              <h1 className="text-5xl font-semibold tracking-tight text-[var(--ink)] max-sm:text-3xl">{user.name}</h1>
              <p className="mt-2 text-lg text-[var(--muted)]">{user.username}</p>
            </div>
            <p className="max-w-xl text-lg leading-7 text-[var(--ink)]/78">{user.bio}</p>
            <p className="flex items-center gap-2 text-base text-[var(--ink)]/75"><MapPin className="size-5" />{user.homeArea}</p>
            <div className="grid max-w-sm grid-cols-2 divide-x divide-[var(--line)]">
              <div>
                <p className="text-2xl font-semibold">{user.followerCount.toLocaleString()}</p>
                <p className="text-[var(--muted)]">followers</p>
              </div>
              <div className="pl-12">
                <p className="text-2xl font-semibold">{user.followingCount.toLocaleString()}</p>
                <p className="text-[var(--muted)]">following</p>
              </div>
            </div>
          </div>
          <div className="space-y-3">
            {!isCurrentUser ? (
              <button
                type="button"
                className={cx(
                  "inline-flex h-12 w-full items-center justify-center rounded-lg text-base outline-none transition",
                  isFollowed ? "bg-[var(--moss)] text-white" : "bg-[var(--moss)] text-white",
                )}
                onClick={() => onToggleFollow?.(user.id)}
              >
                {isFollowed ? "Following" : "Follow"}
              </button>
            ) : null}
            <button
              type="button"
              className="inline-flex h-12 w-full items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper)] text-base outline-none transition hover:bg-[var(--chip)]"
              onClick={() => {
                if (isCurrentUser) setEditOpen(true);
                else setStatus("Profile link ready for the demo.");
              }}
            >
              {isCurrentUser ? "Edit profile" : "Share profile"}
            </button>
            {status ? <p className="text-sm text-[var(--moss)]">{status}</p> : null}
            {isCurrentUser ? (
              <AccountSection
                authUser={authUser}
                busy={accountBusy}
                status={accountStatus || accountTransitionError || ""}
                onSignIn={async () => {
                  setAccountBusy(true);
                  setAccountStatus("");
                  const result = await signInWithGoogle();
                  setAccountBusy(false);
                  if (!result.ok) {
                    setAccountStatus(`Couldn't start Google sign-in: ${result.error}`);
                    return;
                  }
                  if (result.usedFallback) {
                    setAccountStatus("Redirecting to Google (fallback sign-in - state may not carry over)...");
                  }
                }}
                onSignOut={async () => {
                  setAccountBusy(true);
                  setAccountStatus("");
                  const result = await signOutOfAccount();
                  setAccountBusy(false);
                  if (!result.ok) {
                    setAccountStatus(
                      result.signedOut
                        ? `Signed out, but couldn't start a new visitor session: ${result.error}`
                        : `Couldn't sign out: ${result.error}`,
                    );
                    return;
                  }
                  setAccountStatus("Signed out. You're browsing as a new anonymous visitor.");
                  router.replace(`/profile/${result.authUser.id}`);
                }}
              />
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex gap-16 border-b border-[var(--line)] px-1">
        {[[Grid2X2, "Photos"], [Bookmark, "Saved"]].map(([Icon, label]) => {
          const TypedIcon = Icon as typeof Grid2X2;
          return (
            <button
              key={label as string}
              type="button"
              onClick={() => setActiveTab(label as typeof activeTab)}
              className={`flex items-center gap-3 border-b-2 px-6 py-4 text-base ${activeTab === label ? "border-[var(--moss)] text-[var(--moss)]" : "border-transparent text-[var(--ink)]"}`}
            >
              <TypedIcon className="size-5" />{label as string}
            </button>
          );
        })}
      </div>

      {activeTab === "Photos" ? (
        <div className="grid grid-cols-3 gap-1 sm:gap-1.5 lg:gap-2">
          {sortedPhotos.map((photo) => (
            <button
              key={photo.id}
              type="button"
              className="group relative aspect-square overflow-hidden bg-[var(--chip)] text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--moss)]"
              onClick={() => setSelectedPhotoId(photo.id)}
              aria-label={`Open photo details: ${photo.caption}`}
            >
              <Image
                src={photo.imageUrl}
                alt={photo.caption}
                fill
                sizes="(min-width: 1024px) 33vw, 33vw"
                unoptimized={!isOptimizerAllowedSrc(photo.imageUrl)}
                className="object-cover transition duration-300 group-hover:scale-[1.03]"
              />
              <span className="pointer-events-none absolute inset-0 bg-black/0 transition group-hover:bg-black/10 group-focus-visible:bg-black/10" />
              <span className="sr-only">
                {placesById.get(photo.placeId)?.name ?? photo.locationLabel}, {photo.likeCount} likes
              </span>
            </button>
          ))}
          {!sortedPhotos.length ? <p className="col-span-full rounded-lg border border-dashed border-[var(--line)] p-6 text-[var(--muted)]">No uploaded photos yet.</p> : null}
        </div>
      ) : null}

      {activeTab === "Saved" && savedPlaces.length ? (
        <section className="space-y-3">
          <h2 className="text-xl font-semibold">Saved places</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            {savedPlaces.map((place) => (
              <button key={place.id} type="button" className="grid grid-cols-[72px_minmax(0,1fr)_32px] items-center gap-4 rounded-lg border border-[var(--line)] bg-[var(--paper-strong)] p-3 text-left" onClick={() => onOpenPlace?.(place.id)}>
                <Image
                  src={place.coverPhotoUrl}
                  alt=""
                  width={144}
                  height={108}
                  sizes="72px"
                  unoptimized={!isOptimizerAllowedSrc(place.coverPhotoUrl)}
                  className="aspect-[4/3] rounded object-cover"
                />
                <span className="min-w-0">
                  <span className="block truncate text-base text-[var(--ink)]">{place.name}</span>
                  <span className="block truncate text-sm text-[var(--muted)]">{formatPlaceLocation(place, areas)}</span>
                </span>
                <Bookmark className="size-5 fill-[var(--gold)] text-[var(--gold)]" />
              </button>
            ))}
          </div>
        </section>
      ) : null}
      {activeTab === "Saved" && !savedPlaces.length ? (
        <p className="rounded-lg border border-dashed border-[var(--line)] p-6 text-[var(--muted)]">No public saved places to show yet.</p>
      ) : null}
      {editOpen ? (
        <EditProfileModal
          profile={state.profile}
          availableTags={availableTags}
          onClose={() => setEditOpen(false)}
          onSave={(profile) => {
            updateProfile(profile);
            setEditOpen(false);
            setStatus("Profile updated.");
          }}
        />
      ) : null}
      {selectedPhoto ? (
        <PhotoDetailModal
          photo={selectedPhoto}
          place={placesById.get(selectedPhoto.placeId)}
          onClose={() => setSelectedPhotoId(null)}
          onOpenPlace={(placeId) => {
            setSelectedPhotoId(null);
            onOpenPlace?.(placeId);
          }}
        />
      ) : null}
    </section>
  );
}

function PhotoDetailModal({
  photo,
  place,
  onClose,
  onOpenPlace,
}: {
  photo: Photo;
  place?: Place;
  onClose: () => void;
  onOpenPlace?: (placeId: string) => void;
}) {
  const takenLabel = new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(photo.createdAt));
  const photoCredit = attributionForPhoto(photo.imageUrl, photo.attribution);

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/55 px-3 py-6 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="photo-detail-title"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="grid max-h-[min(860px,calc(100vh-3rem))] w-full max-w-5xl overflow-hidden rounded-lg bg-[var(--paper-strong)] text-[var(--ink)] shadow-[0_24px_70px_rgba(0,0,0,0.25)] md:grid-cols-[minmax(0,1.15fr)_minmax(320px,0.85fr)]">
        <div className="grid min-h-0 place-items-center bg-black">
          <Image
            src={photo.imageUrl}
            alt={photo.caption}
            width={1600}
            height={1067}
            sizes="(min-width: 768px) 55vw, 100vw"
            unoptimized={!isOptimizerAllowedSrc(photo.imageUrl)}
            className="h-auto max-h-[70vh] w-full object-contain md:max-h-[min(860px,calc(100vh-3rem))]"
          />
        </div>
        <div className="min-h-0 overflow-auto p-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p id="photo-detail-title" className="text-xl font-semibold">
                {place?.name ?? photo.locationLabel}
              </p>
              <p className="mt-1 flex items-center gap-1.5 text-sm text-[var(--muted)]">
                <MapPin className="size-4 shrink-0" aria-hidden="true" />
                <span>{photo.locationLabel}</span>
              </p>
            </div>
            <button type="button" className="grid size-9 shrink-0 place-items-center rounded-full hover:bg-[var(--chip)]" aria-label="Close photo details" onClick={onClose}>
              <X className="size-5" aria-hidden="true" />
            </button>
          </div>

          <p className="mt-5 text-base leading-7 text-[var(--ink)]/82">{photo.caption}</p>

          <dl className="mt-6 grid gap-4 text-sm">
            <div className="flex items-center justify-between gap-4 border-t border-[var(--line)] pt-4">
              <dt className="text-[var(--muted)]">Likes</dt>
              <dd className="inline-flex items-center gap-1.5 font-semibold">
                <Heart className="size-4" aria-hidden="true" />
                {photo.likeCount.toLocaleString()}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 border-t border-[var(--line)] pt-4">
              <dt className="text-[var(--muted)]">Posted</dt>
              <dd className="font-semibold">{takenLabel}</dd>
            </div>
            {photo.shotAtTimeOfDay ? (
              <div className="flex items-center justify-between gap-4 border-t border-[var(--line)] pt-4">
                <dt className="text-[var(--muted)]">Best time</dt>
                <dd className="font-semibold">{photo.shotAtTimeOfDay}</dd>
              </div>
            ) : null}
            {photo.metadataText ? (
              <div className="border-t border-[var(--line)] pt-4">
                <dt className="text-[var(--muted)]">Details</dt>
                <dd className="mt-1 font-semibold">{photo.metadataText}</dd>
              </div>
            ) : null}
            {photoCredit ? (
              <div className="flex items-center justify-between gap-4 border-t border-[var(--line)] pt-4">
                <dt className="text-[var(--muted)]">Source</dt>
                <dd className="font-semibold">
                  {photoCredit.sourceUrl ? (
                    <a href={photoCredit.sourceUrl} target="_blank" rel="noopener noreferrer nofollow" className="underline-offset-2 hover:underline">
                      {attributionLabel(photoCredit)}
                    </a>
                  ) : (
                    attributionLabel(photoCredit)
                  )}
                </dd>
              </div>
            ) : null}
          </dl>

          {photo.tags.length ? (
            <div className="mt-6 flex flex-wrap gap-2">
              {photo.tags.map((tag) => (
                <span key={tag} className="rounded-full bg-[var(--chip)] px-3 py-1.5 text-xs capitalize text-[var(--ink)]/74">
                  {tag}
                </span>
              ))}
            </div>
          ) : null}

          {place ? (
            <button
              type="button"
              className="mt-6 inline-flex h-11 items-center justify-center rounded-lg bg-[var(--moss)] px-5 text-sm font-semibold text-white outline-none transition hover:opacity-92 focus-visible:ring-2 focus-visible:ring-[var(--moss)] focus-visible:ring-offset-2"
              onClick={() => onOpenPlace?.(place.id)}
            >
              View place
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function AccountSection({
  authUser,
  busy,
  status,
  onSignIn,
  onSignOut,
}: {
  authUser: { id: string; email: string | null; name: string | null; isAnonymous: boolean } | null;
  busy: boolean;
  status: string;
  onSignIn: () => void;
  onSignOut: () => void;
}) {
  const isGoogleLinked = Boolean(authUser && !authUser.isAnonymous);

  return (
    <div className="rounded-lg border border-[var(--line)] bg-[var(--paper)] p-3 text-sm">
      {isGoogleLinked ? (
        <>
          <p className="font-semibold text-[var(--ink)]">{authUser?.name ?? "Google account"}</p>
          {authUser?.email ? <p className="truncate text-[var(--muted)]">{authUser.email}</p> : null}
          <button
            type="button"
            disabled={busy}
            className="mt-2 inline-flex h-10 w-full items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper-strong)] text-sm outline-none transition hover:bg-[var(--chip)] disabled:opacity-60"
            onClick={onSignOut}
          >
            Sign out
          </button>
        </>
      ) : (
        <>
          <p className="text-[var(--muted)]">Browsing anonymously. Sign in to keep this profile on any device.</p>
          <button
            type="button"
            disabled={busy}
            className="mt-2 inline-flex h-10 w-full items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper-strong)] text-sm outline-none transition hover:bg-[var(--chip)] disabled:opacity-60"
            onClick={onSignIn}
          >
            Sign in with Google
          </button>
        </>
      )}
      {status ? <p className="mt-2 text-xs text-[var(--muted)]" aria-live="polite">{status}</p> : null}
    </div>
  );
}

function FavoriteTags({ tags }: { tags: string[] }) {
  return (
    <div>
      <p className="mb-3 text-base font-semibold">Favorite tags</p>
      <div className="flex flex-wrap gap-3">
        {tags.map((tag) => (
          <span key={tag} className="rounded-full bg-[var(--chip)] px-5 py-2 text-sm capitalize text-[var(--ink)]/80">{tag}</span>
        ))}
        {!tags.length ? <span className="text-sm text-[var(--muted)]">No favorite tags yet.</span> : null}
      </div>
    </div>
  );
}

function EditProfileModal({
  profile,
  availableTags,
  onClose,
  onSave,
}: {
  profile: EditableProfile;
  availableTags: string[];
  onClose: () => void;
  onSave: (profile: EditableProfile) => void;
}) {
  const [draft, setDraft] = useState<EditableProfile>(() => ({
    ...profile,
    favoriteTags: [...profile.favoriteTags],
  }));
  const [customTag, setCustomTag] = useState("");
  const selected = new Set(draft.favoriteTags);
  const profileTags = availableTags.slice(0, 32);

  const updateField = (field: keyof EditableProfile, value: string) => {
    setDraft((prev) => ({ ...prev, [field]: value }));
  };
  const toggleTag = (tag: string) => {
    setDraft((prev) => ({
      ...prev,
      favoriteTags: selected.has(tag)
        ? prev.favoriteTags.filter((item) => item !== tag)
        : [...prev.favoriteTags, tag].slice(0, 8),
    }));
  };
  const addCustomTag = () => {
    const tag = customTag.trim().toLowerCase();
    if (!tag) return;
    setDraft((prev) => ({
      ...prev,
      favoriteTags: Array.from(new Set([...prev.favoriteTags, tag])).slice(0, 8),
    }));
    setCustomTag("");
  };

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/35 px-4 py-6 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="edit-profile-title">
      <div className="max-h-[min(760px,calc(100vh-3rem))] w-full max-w-2xl overflow-auto rounded-lg border border-[var(--line)] bg-[var(--paper-strong)] p-5 text-[var(--ink)]" style={{ boxShadow: "var(--elevated-shadow)" }}>
        <div className="flex items-start justify-between gap-4">
          <div>
            <p id="edit-profile-title" className="text-xl font-semibold">Edit profile</p>
            <p className="mt-1 text-sm leading-5 text-[var(--muted)]">Update how your Oculi profile looks and what tag updates you receive.</p>
          </div>
          <button type="button" className="grid size-9 place-items-center rounded-full hover:bg-[var(--chip)]" aria-label="Close edit profile" onClick={onClose}>
            <X className="size-5" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-6 grid gap-5 sm:grid-cols-[132px_minmax(0,1fr)]">
          <div className="space-y-3">
            {/* draft.avatarUrl is whatever the user pasted -- never send unknown hosts through the optimizer. */}
            <Image
              src={draft.avatarUrl || "/generated/default-avatar.svg"}
              alt=""
              width={112}
              height={112}
              unoptimized={!isOptimizerAllowedSrc(draft.avatarUrl)}
              className="size-28 rounded-full bg-[var(--chip)] object-cover ring-1 ring-[var(--line)]"
            />
            <p className="text-xs leading-5 text-[var(--muted)]">Paste an image URL to change the demo avatar.</p>
          </div>
          <div className="grid gap-3">
            <label className="grid gap-1 text-sm font-semibold">
              Name
              <input className="rounded-md border border-[var(--line)] bg-[var(--paper)] px-3 py-2 font-normal text-[var(--ink)]" value={draft.name} onChange={(event) => updateField("name", event.target.value)} />
            </label>
            <label className="grid gap-1 text-sm font-semibold">
              Username
              <input className="rounded-md border border-[var(--line)] bg-[var(--paper)] px-3 py-2 font-normal text-[var(--ink)]" value={draft.username} onChange={(event) => updateField("username", event.target.value)} />
            </label>
            <label className="grid gap-1 text-sm font-semibold">
              Avatar URL
              <input className="rounded-md border border-[var(--line)] bg-[var(--paper)] px-3 py-2 font-normal text-[var(--ink)]" value={draft.avatarUrl} onChange={(event) => updateField("avatarUrl", event.target.value)} />
            </label>
            <label className="grid gap-1 text-sm font-semibold">
              Home area
              <input className="rounded-md border border-[var(--line)] bg-[var(--paper)] px-3 py-2 font-normal text-[var(--ink)]" value={draft.homeArea} onChange={(event) => updateField("homeArea", event.target.value)} />
            </label>
            <label className="grid gap-1 text-sm font-semibold">
              Bio
              <textarea className="min-h-24 resize-y rounded-md border border-[var(--line)] bg-[var(--paper)] px-3 py-2 font-normal leading-6 text-[var(--ink)]" value={draft.bio} onChange={(event) => updateField("bio", event.target.value)} />
            </label>
          </div>
        </div>

        <fieldset className="mt-6">
          <legend className="text-sm font-semibold">Favorite tags</legend>
          <p className="mt-1 text-sm text-[var(--muted)]">These drive your notification updates. Choose up to 8.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {profileTags.map((tag) => {
              const isSelected = selected.has(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  className={cx(
                    "inline-flex items-center gap-2 rounded-full border px-3 py-2 text-sm capitalize outline-none transition",
                    isSelected
                      ? "border-[var(--moss)] bg-[var(--moss)] text-white"
                      : "border-[var(--line)] bg-[var(--paper)] text-[var(--ink)] hover:bg-[var(--chip)]",
                  )}
                  aria-pressed={isSelected}
                  onClick={() => toggleTag(tag)}
                >
                  {isSelected ? <Check className="size-3.5" aria-hidden="true" /> : null}
                  {tag}
                </button>
              );
            })}
          </div>
          <div className="mt-4 flex gap-2">
            <input
              className="min-w-0 flex-1 rounded-md border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)]"
              placeholder="Add custom tag"
              value={customTag}
              onChange={(event) => setCustomTag(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  addCustomTag();
                }
              }}
            />
            <button type="button" className="rounded-md border border-[var(--line)] px-4 py-2 text-sm hover:bg-[var(--chip)]" onClick={addCustomTag}>
              Add
            </button>
          </div>
        </fieldset>

        <div className="mt-6 flex flex-wrap justify-end gap-3">
          <button type="button" className="h-11 rounded-lg border border-[var(--line)] px-5 hover:bg-[var(--chip)]" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="h-11 rounded-lg bg-[var(--moss)] px-5 text-white" onClick={() => onSave(draft)}>
            Save profile
          </button>
        </div>
      </div>
    </div>
  );
}
