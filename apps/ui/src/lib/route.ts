import { useCallback, useEffect, useState } from "react";

export type AppTab = "overview" | "settings";

export type Route =
  | { view: "apps" }
  | { view: "app"; appId: string; tab: AppTab }
  | { view: "activity" }
  | { view: "health" }
  | { view: "cloudflare" }
  | { view: "github" }
  | { view: "runtime" };

export type StationSection =
  "apps" | "activity" | "health" | "cloudflare" | "github" | "runtime";

export const APPS_HASH = "#/apps";

export function appHash(appId: string, tab: AppTab = "overview"): string {
  const base = `${APPS_HASH}/${encodeURIComponent(appId)}`;
  return tab === "settings" ? `${base}/settings` : base;
}

export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  let parts: string[];
  try {
    parts = raw.map((part) => decodeURIComponent(part));
  } catch {
    return { view: "apps" };
  }

  const [first, second, third] = parts;
  if (parts.length === 1) {
    if (first === "activity") return { view: "activity" };
    if (first === "health") return { view: "health" };
    if (first === "cloudflare") return { view: "cloudflare" };
    if (first === "github") return { view: "github" };
    if (first === "runtime") return { view: "runtime" };
    if (first === "apps") return { view: "apps" };
  }
  if (first === "apps" && second !== undefined) {
    if (parts.length === 2) {
      return { view: "app", appId: second, tab: "overview" };
    }
    if (parts.length === 3 && third === "settings") {
      return { view: "app", appId: second, tab: "settings" };
    }
  }
  return { view: "apps" };
}

export function sectionOf(route: Route): StationSection {
  return route.view === "app" ? "apps" : route.view;
}

export function useRoute(): {
  route: Route;
  navigate: (hash: string) => void;
  replace: (hash: string) => void;
} {
  const [route, setRoute] = useState<Route>(() =>
    parseRoute(window.location.hash),
  );

  useEffect(() => {
    function handleHashChange(): void {
      setRoute(parseRoute(window.location.hash));
    }

    window.addEventListener("hashchange", handleHashChange);
    if (window.location.hash === "" || window.location.hash === "#") {
      window.history.replaceState(null, "", APPS_HASH);
      setRoute({ view: "apps" });
    }
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  const navigate = useCallback((hash: string): void => {
    if (window.location.hash === hash) return;
    window.location.hash = hash;
  }, []);

  const replace = useCallback((hash: string): void => {
    if (window.location.hash !== hash) {
      window.history.replaceState(null, "", hash);
    }
    setRoute(parseRoute(hash));
  }, []);

  return { route, navigate, replace };
}
