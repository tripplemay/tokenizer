/* eslint-disable */
import React, { useCallback, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import NavLink from "components/link/NavLink";
import DashIcon from "components/icons/DashIcon";

export const SidebarLinks = (props: { routes: RoutesType[]; onNavigate?: () => void }): JSX.Element => {
  const pathname = usePathname();
  const t = useTranslations();
  const { routes, onNavigate } = props;
  const [pendingPath, setPendingPath] = useState<string | null>(null);

  useEffect(() => {
    setPendingPath(null);
  }, [pathname]);

  const isActive = useCallback(
    (routePath: string) => {
      if (!pathname) return false;
      if (routePath === "/") return pathname === "/";
      return pathname === routePath || pathname.startsWith(routePath + "/");
    },
    [pathname]
  );

  const createLinks = (routes: RoutesType[]) => {
    return routes.map((route, index) => {
      const href = route.layout ? route.layout + "/" + route.path : route.path;
      const active = isActive(route.path);
      const pending = pendingPath === href && !active;
      const highlighted = active || pending;
      // route.name is a translation key (e.g. "nav.overview").
      const label = t(route.name);
      return (
        <NavLink
          key={index}
          href={href}
          prefetch={false}
          onClick={() => {
            if (href !== pathname) setPendingPath(href);
            onNavigate?.();
          }}
        >
          <div className="relative mb-3 flex hover:cursor-pointer">
            <li
              className="my-[3px] flex cursor-pointer items-center px-8"
              key={index}
            >
              <span
                className={`${
                  highlighted
                    ? "font-bold text-brand-500 dark:text-white"
                    : "font-medium text-gray-600"
                }`}
              >
                {route.icon ? route.icon : <DashIcon />}{" "}
              </span>
              <p
                className={`leading-1 ml-4 flex ${
                  highlighted
                    ? "font-bold text-navy-700 dark:text-white"
                    : "font-medium text-gray-600"
                } ${pending ? "animate-pulse" : ""}`}
              >
                {label}
              </p>
            </li>
            {highlighted ? (
              <div
                className={`absolute right-0 top-px h-9 w-1 rounded-lg bg-brand-500 dark:bg-brand-400 ${
                  pending ? "animate-pulse opacity-70" : ""
                }`}
              />
            ) : null}
          </div>
        </NavLink>
      );
    });
  };

  return <>{createLinks(routes)}</>;
};

export default SidebarLinks;
