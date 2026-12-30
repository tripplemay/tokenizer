"use client";

import React, { Suspense, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import routes from "@/routes";
import { getActiveRoute, isWindowAvailable } from "@/utils/navigation";
import Navbar from "@/components/navbar";
import Sidebar from "@/components/sidebar";
import Footer from "@/components/footer/Footer";
import { TimezoneReporter } from "./_components/timezone-reporter";
import { TimezoneProvider } from "@/components/timezone-context";
import { NavigationProgress } from "./_components/navigation-progress";
import { DEFAULT_TIMEZONE, type TimezoneMode } from "@/shared/timezone";

export function AdminShell({
  banner,
  initialTimezone = null,
  initialEffectiveTimezone = DEFAULT_TIMEZONE,
  initialTimezoneMode = "auto",
  children,
}: {
  banner: React.ReactNode;
  initialTimezone?: string | null;
  initialEffectiveTimezone?: string;
  initialTimezoneMode?: TimezoneMode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  if (isWindowAvailable()) document.documentElement.dir = "ltr";

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  // Login routes render full-bleed with their own brand shell — bypass
  // the admin sidebar/navbar so unauthenticated users don't see nav
  // links they can't use.
  if (pathname?.startsWith("/login")) {
    return (
      <>
        <Suspense fallback={null}>
          <NavigationProgress />
        </Suspense>
        {children}
      </>
    );
  }

  return (
    <TimezoneProvider initialTimezone={initialEffectiveTimezone} initialMode={initialTimezoneMode}>
      <div className="flex h-full w-full bg-background-100 dark:bg-background-900">
        <Suspense fallback={null}>
          <NavigationProgress />
        </Suspense>
        <Sidebar routes={routes} open={open} setOpen={setOpen} variant="admin" />
        <div className="h-full w-full font-dm dark:bg-navy-900">
          <main className="mx-2.5 flex-none transition-all dark:bg-navy-900 md:pr-2 xl:ml-[323px]">
            <div>
              <Navbar
                onOpenSidenav={() => setOpen(!open)}
                brandText={getActiveRoute(routes, pathname || "/")}
                secondary={false}
              />
              {banner && (
                <div className="mx-auto px-2 pt-2 md:px-2">
                  {banner}
                </div>
              )}
              <div className="mx-auto min-h-screen p-2 !pt-[10px] md:p-2">
                {children}
              </div>
              <div className="p-3">
                <Footer />
              </div>
            </div>
          </main>
        </div>
        <TimezoneReporter initialTimezone={initialTimezone} initialMode={initialTimezoneMode} />
      </div>
    </TimezoneProvider>
  );
}
