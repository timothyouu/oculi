"use client";

import { useState, type ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { Bookmark, Compass, Map, PlusCircle, UserRound } from "lucide-react";
import { useRouter } from "next/navigation";
import { useDemoState } from "@/lib/demo-state";
import { isOptimizerAllowedSrc } from "@/lib/image-attribution";
import type { User } from "../lib/types";
import { PersistenceStatusBanner } from "./persistence-status-banner";
import { TopNav } from "./top-nav";
import { UploadModal } from "./upload-modal";

type ShellNavItem = {
  id: string;
  label: string;
  href?: string;
};

type AppShellProps = {
  children: ReactNode;
  rightRail?: ReactNode;
  currentUser?: User;
  areaLabel?: string;
  activeItem?: string;
  savedCount?: number;
  navItems?: ShellNavItem[];
  onNavigate?: (item: ShellNavItem) => void;
  onOpenUpload?: () => void;
  onOpenSaved?: () => void;
  onOpenProfile?: (userId: string) => void;
  uploadInitialPlaceId?: string;
};

function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(" ");
}

export function AppShell({
  children,
  rightRail,
  currentUser,
  areaLabel,
  activeItem = "discover",
  savedCount,
  navItems,
  onNavigate,
  onOpenUpload,
  onOpenSaved,
  onOpenProfile,
  uploadInitialPlaceId,
}: AppShellProps) {
  const router = useRouter();
  const demo = useDemoState();
  const [uploadOpen, setUploadOpen] = useState(false);
  const shellCurrentUser = currentUser ?? demo.currentUser;
  const shellSavedCount = savedCount ?? demo.savedPlaceIds.length;
  const handleNavigate = onNavigate ?? ((item: ShellNavItem) => router.push(item.href ?? "/"));
  const handleOpenUpload = onOpenUpload ?? (() => setUploadOpen(true));
  const handleOpenSaved = onOpenSaved ?? (() => router.push("/saved"));
  const handleOpenProfile =
    onOpenProfile ??
    ((userId: string) => {
      if (demo.hasLoadedRemoteState) router.push(`/profile/${userId}`);
    });
  const mobileItems = [
    { id: "discover", label: "Discover", icon: Compass, href: "/" },
    { id: "map", label: "Map", icon: Map, href: "/map" },
    { id: "add", label: "Add", icon: PlusCircle },
    { id: "saved", label: "Saved", icon: Bookmark, href: "/saved" },
    { id: "profile", label: "Profile", icon: UserRound },
  ];

  return (
    <div className="min-h-screen text-[var(--ink)]">
      <PersistenceStatusBanner />
      <TopNav
        areaLabel={areaLabel}
        activeItem={activeItem}
        navItems={navItems}
        currentUser={shellCurrentUser}
        savedCount={shellSavedCount}
        onNavigate={handleNavigate}
        onOpenUpload={handleOpenUpload}
        onOpenSaved={handleOpenSaved}
        onOpenProfile={handleOpenProfile}
      />

      <main
        className={cx(
          "mx-auto grid w-full max-w-[1320px] grid-cols-1 gap-5 px-5 py-6 pb-28 sm:px-8 lg:pb-8",
          Boolean(rightRail) && "lg:grid-cols-[minmax(0,1fr)_360px]",
        )}
      >
        <section aria-label="Discover content" className="min-w-0">
          {children}
        </section>
        {rightRail ? (
          <aside className="hidden min-w-0 lg:block" aria-label="Discovery side panel">
            <div className="sticky top-20 space-y-4">{rightRail}</div>
          </aside>
        ) : null}
      </main>

      <footer className="border-t border-[var(--line)] px-5 pb-28 pt-6 text-center text-sm text-[var(--muted)] sm:px-8 md:pb-6">
        <div className="mx-auto max-w-[1320px]">
          <Link href="/terms" className="hover:text-[var(--ink)]">
            Terms
          </Link>
          {" · "}
          <Link href="/privacy" className="hover:text-[var(--ink)]">
            Privacy
          </Link>
        </div>
      </footer>

      <nav
        className="fixed inset-x-0 bottom-0 z-40 border-t border-[var(--line)] bg-[var(--mobile-nav-bg)] px-3 pb-[env(safe-area-inset-bottom)] pt-2 shadow-[0_-10px_30px_rgba(39,34,27,0.08)] backdrop-blur-xl md:hidden"
        aria-label="Mobile navigation"
      >
        <div className="mx-auto grid max-w-md grid-cols-5 gap-1">
          {mobileItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeItem === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={cx(
                  "flex flex-col items-center gap-1 rounded-md px-2 py-2 text-[11px] outline-none transition",
                  isActive ? "text-[var(--moss)]" : "text-[var(--ink)]/70 hover:bg-[var(--chip)]",
                )}
                aria-current={isActive ? "page" : undefined}
                onClick={() => {
                  if (item.id === "add") handleOpenUpload();
                  else if (item.id === "saved") handleOpenSaved();
                  else if (item.id === "profile" && shellCurrentUser) handleOpenProfile(shellCurrentUser.id);
                  else handleNavigate({ id: item.id, label: item.label, href: item.href });
                }}
              >
                {item.id === "profile" ? (
                  <span
                    className={cx(
                      "grid size-7 place-items-center overflow-hidden rounded-full bg-[var(--chip)]",
                      isActive
                        ? "ring-[3px] ring-[var(--moss)] ring-offset-2 ring-offset-[var(--mobile-nav-bg)]"
                        : "ring-1 ring-[var(--line)]",
                    )}
                    aria-hidden="true"
                  >
                    {shellCurrentUser?.avatarUrl ? (
                      <Image
                        src={shellCurrentUser.avatarUrl}
                        alt=""
                        width={28}
                        height={28}
                        unoptimized={!isOptimizerAllowedSrc(shellCurrentUser.avatarUrl)}
                        className="size-full object-cover"
                      />
                    ) : (
                      <Icon className="size-4" aria-hidden="true" />
                    )}
                  </span>
                ) : (
                  <Icon className="size-5" aria-hidden="true" />
                )}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
      <UploadModal
        open={uploadOpen}
        places={demo.places}
        initialPlaceId={uploadInitialPlaceId}
        onClose={() => setUploadOpen(false)}
        onSubmit={async (input) => {
          const place = demo.places.find((item) => item.id === input.placeId);
          await demo.addPhoto({
            placeId: input.placeId,
            imageUrl: input.previewUrl,
            file: input.file,
            caption: input.caption,
            metadataText: input.metadataText,
            shotAtTimeOfDay: input.bestLight,
            tags: input.tags,
            locationLabel: place?.name ?? input.approximateLocationLabel ?? "Selected Oculi place"
          });
        }}
      />
    </div>
  );
}
