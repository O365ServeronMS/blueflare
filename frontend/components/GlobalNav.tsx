"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { CircleUser, Clock3, LayoutDashboard, Heart, LogOut, Menu, Search, User, X } from "lucide-react";
import { SearchSuggest } from "@/components/SearchSuggest";
import { BlueflareIcon } from "@/components/logo/BlueflareIcon";
import { BlueflareWordmark } from "@/components/logo/BlueflareWordmark";
import { useAccountDetails } from "@/components/useAccount";
import { createReturnToPath, getActiveNavKey } from "@/lib/navigation";

const primaryItems = [
  { key: "home", href: "/", label: "Trang chủ" },
  { key: "phim-le", href: "/list/phim-le", label: "Phim lẻ" },
  { key: "phim-bo", href: "/list/phim-bo", label: "Phim bộ" },
  { key: "tv-shows", href: "/list/tv-shows", label: "TV Shows" },
  { key: "hoat-hinh", href: "/list/hoat-hinh", label: "Hoạt hình" },
];

const utilityItems = [
  { href: "/favorites", label: "Yêu thích", icon: Heart },
  { href: "/history", label: "Lịch sử", icon: Clock3 },
];

type GlobalNavProps = {
  featureSearch?: boolean;
  featureLocalLibrary?: boolean;
};

export function GlobalNav({ featureSearch = true, featureLocalLibrary = true }: GlobalNavProps) {
  const pathname = usePathname();
  // Populated client-side only, after hydration — used solely to infer the
  // active tab on /movie/* detail pages from ?returnTo=. Empty on first
  // paint means no tab lights up rather than the wrong one flashing.
  const [search, setSearch] = useState("");
  const [scrolled, setScrolled] = useState(pathname !== "/");
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const activeKey = getActiveNavKey(pathname, search);
  const { state: account, admin: isAdmin } = useAccountDetails(pathname);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement>(null);
  const onAuthPage = pathname === "/login" || pathname === "/signup";
  const returnTo = onAuthPage ? "" : createReturnToPath(pathname, search);
  const loginHref = returnTo ? `/login?returnTo=${encodeURIComponent(returnTo)}` : "/login";
  const visibleUtilityItems = featureLocalLibrary
    ? utilityItems
    : utilityItems.filter((item) => item.href !== "/favorites" && item.href !== "/history");

  useEffect(() => {
    function syncLocation() {
      setSearch(window.location.search);
      setScrolled(window.scrollY > 28 || window.location.pathname !== "/");
    }
    function onScroll() {
      setScrolled(window.scrollY > 28 || window.location.pathname !== "/");
    }
    syncLocation();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pageshow", syncLocation);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pageshow", syncLocation);
    };
  }, [pathname]);

  useEffect(() => {
    if (!accountOpen) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setAccountOpen(false);
    }
    function onPointer(event: PointerEvent) {
      if (accountRef.current && !accountRef.current.contains(event.target as Node)) setAccountOpen(false);
    }
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [accountOpen]);

  async function logout() {
    setAccountOpen(false);
    setMenuOpen(false);
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "include", cache: "no-store" });
    } catch {
      // Fall through: reload re-checks the session either way.
    }
    window.location.assign("/");
  }

  useEffect(() => {
    if (!menuOpen && !searchOpen) return;
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setMenuOpen(false);
        setSearchOpen(false);
      }
    }
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [menuOpen, searchOpen]);

  function closePanels() {
    setMenuOpen(false);
    setSearchOpen(false);
    setAccountOpen(false);
  }

  return (
    <header
      className="bf-nav-surface fixed inset-x-0 top-0 z-50 transition-colors duration-300"
      data-scrolled={scrolled}
      data-open={menuOpen || searchOpen}
    >
      <nav className="bf-nav-row bf-content-width bf-page-gutter flex items-center gap-5" aria-label="Điều hướng chính">
        <a href="/" onClick={closePanels} className="flex shrink-0 items-center gap-2" aria-label="Blueflare - Trang chủ">
          <BlueflareIcon className="h-6 w-6 shrink-0 md:h-7 md:w-7" />
          <BlueflareWordmark className="hidden h-[17px] w-auto sm:block md:h-5" />
        </a>

        <div className="hidden min-w-0 items-center gap-4 lg:flex">
          {primaryItems.map((item) => (
            <a
              key={item.key}
              href={item.href}
              aria-current={activeKey === item.key ? "page" : undefined}
              // No size utility: the old twMerge call dropped `text-control` (it reads
              // `text-silver` as the same group), and this keeps the shipped look.
              className={activeKey === item.key
                ? "relative py-5 font-medium text-chalk-white transition-colors after:absolute after:inset-x-0 after:bottom-3 after:h-0.5 after:bg-netflix-red"
                : "relative py-5 font-medium text-silver transition-colors hover:text-chalk-white"}
            >
              {item.label}
            </a>
          ))}
        </div>

        <div className="ml-auto flex items-center">
          {featureSearch ? (
            <button
              type="button"
              aria-label={searchOpen ? "Đóng tìm kiếm" : "Mở tìm kiếm"}
              aria-expanded={searchOpen}
              onClick={() => { setSearchOpen((open) => !open); setMenuOpen(false); }}
              className="grid h-11 w-11 place-items-center text-chalk-white transition-colors hover:text-silver"
            >
              {searchOpen ? <X className="h-5 w-5" /> : <Search className="h-5 w-5" />}
            </button>
          ) : null}

          <div className="hidden items-center md:flex">
            {visibleUtilityItems.map((item) => {
              const Icon = item.icon;
              return (
                <a key={item.href} href={item.href} aria-label={item.label} className="grid h-11 w-10 place-items-center text-silver transition-colors hover:text-chalk-white">
                  <Icon className="h-[18px] w-[18px]" />
                </a>
              );
            })}
            {/* Fixed 40px slot in every state so the nav never shifts. Login is the SSR/loading default so it paints with the other buttons. */}
            <div ref={accountRef} className="relative h-11 w-10">
              {account === "user" ? (
                <>
                  <button
                    type="button"
                    aria-label="Tài khoản"
                    aria-haspopup="menu"
                    aria-expanded={accountOpen}
                    onClick={() => setAccountOpen((open) => !open)}
                    className="grid h-11 w-10 place-items-center text-chalk-white transition-colors hover:text-silver"
                  >
                    <CircleUser className="h-[18px] w-[18px]" />
                  </button>
                  {accountOpen ? (
                    <div role="menu" aria-label="Tài khoản" className="absolute right-0 top-full z-50 mt-1 w-44 rounded border border-white/10 bg-black py-1 shadow-xl">
                      {isAdmin ? (
                        <a role="menuitem" href="/admin" onClick={closePanels} className="flex min-h-10 items-center gap-3 px-4 text-control text-silver hover:bg-graphite hover:text-chalk-white">
                          <LayoutDashboard className="h-4 w-4" aria-hidden="true" />
                          Admin Dashboard
                        </a>
                      ) : null}
                      <button type="button" role="menuitem" onClick={logout} className="flex min-h-10 w-full items-center gap-3 px-4 text-left text-control text-silver hover:bg-graphite hover:text-chalk-white">
                        <LogOut className="h-4 w-4" aria-hidden="true" />
                        Đăng xuất
                      </button>
                    </div>
                  ) : null}
                </>
              ) : (
                <a href={loginHref} aria-label="Đăng nhập" title="Đăng nhập" className="grid h-11 w-10 place-items-center text-silver transition-colors hover:text-chalk-white">
                  <User className="h-[18px] w-[18px]" />
                </a>
              )}
            </div>
          </div>

          <button
            type="button"
            aria-label={menuOpen ? "Đóng menu" : "Mở menu"}
            aria-expanded={menuOpen}
            onClick={() => { setMenuOpen((open) => !open); setSearchOpen(false); }}
            className="grid h-11 w-11 place-items-center text-chalk-white lg:hidden"
          >
            {menuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </nav>

      {featureSearch && searchOpen ? (
        <div className="bf-content-width bf-page-gutter border-t border-white/10 bg-black pb-5 pt-4">
          <div className="ml-auto max-w-xl">
            <SearchSuggest autoFocus />
          </div>
        </div>
      ) : null}

      {menuOpen ? (
        <div className="border-t border-white/10 bg-black px-4 pb-5 pt-2 lg:hidden">
          <div className="grid">
            {primaryItems.map((item) => (
              <a
                key={item.key}
                href={item.href}
                onClick={closePanels}
                aria-current={activeKey === item.key ? "page" : undefined}
                className={`border-b border-white/10 py-3.5 font-medium ${activeKey === item.key ? "text-chalk-white" : "text-silver"}`}
              >
                {item.label}
              </a>
            ))}
          </div>
          <div className="mt-3 grid grid-cols-3 gap-2">
            {visibleUtilityItems.map((item) => {
              const Icon = item.icon;
              return (
                <a key={item.href} href={item.href} onClick={closePanels} className="flex min-h-11 items-center justify-center gap-2 rounded px-2 text-caption font-medium text-silver hover:bg-graphite hover:text-chalk-white">
                  <Icon className="h-4 w-4" />
                  {item.label}
                </a>
              );
            })}
            {account === "user" && isAdmin ? (
              <a href="/admin" onClick={closePanels} className="flex min-h-11 items-center justify-center gap-2 rounded px-2 text-caption font-medium text-silver hover:bg-graphite hover:text-chalk-white">
                <LayoutDashboard className="h-4 w-4" />
                Admin
              </a>
            ) : null}
            {account === "user" ? (
              <button type="button" onClick={logout} className="flex min-h-11 items-center justify-center gap-2 rounded px-2 text-caption font-medium text-silver hover:bg-graphite hover:text-chalk-white">
                <LogOut className="h-4 w-4" />
                Đăng xuất
              </button>
            ) : (
              <a href={loginHref} onClick={closePanels} className="flex min-h-11 items-center justify-center gap-2 rounded px-2 text-caption font-medium text-silver hover:bg-graphite hover:text-chalk-white">
                <User className="h-4 w-4" />
                Đăng nhập
              </a>
            )}
          </div>
        </div>
      ) : null}
    </header>
  );
}
