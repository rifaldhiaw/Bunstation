import { useEffect, useRef, useState } from "react";
import type { AppWithEnvironments } from "@bunstation/shared";
import type { Meta } from "./api.ts";
import { ChevronIcon, PlusIcon, StationMark } from "./icons.tsx";

interface TopBarProps {
  meta: Meta | null;
  apps: AppWithEnvironments[];
  selectedAppId: string | null;
  activityActive: boolean;
  cloudflareActive: boolean;
  cloudflareConnected: boolean;
  githubActive: boolean;
  githubConnected: boolean;
  runtimeActive: boolean;
  onSelectApp: (appId: string) => void;
  onSelectActivity: () => void;
  onSelectCloudflare: () => void;
  onSelectGitHub: () => void;
  onSelectRuntime: () => void;
  onNewApp: () => void;
}

export function TopBar({
  meta,
  apps,
  selectedAppId,
  activityActive,
  cloudflareActive,
  cloudflareConnected,
  githubActive,
  githubConnected,
  runtimeActive,
  onSelectApp,
  onSelectActivity,
  onSelectCloudflare,
  onSelectGitHub,
  onSelectRuntime,
  onNewApp,
}: TopBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const selectedApp = apps.find((app) => app.id === selectedAppId) ?? null;
  const inAppView =
    !activityActive && !cloudflareActive && !githubActive && !runtimeActive;

  useEffect(() => {
    if (!menuOpen) return;

    function handlePointerDown(event: PointerEvent): void {
      const wrap = wrapRef.current;
      if (
        wrap !== null &&
        event.target instanceof Node &&
        !wrap.contains(event.target)
      ) {
        setMenuOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  function toggleMenu(): void {
    setMenuOpen((current) => !current);
  }

  function chooseApp(appId: string): void {
    setMenuOpen(false);
    onSelectApp(appId);
  }

  return (
    <header className="topbar">
      <div className="topbar__inner">
        <div className="topbar__brand">
          <StationMark className="topbar__mark" />
          <span className="topbar__wordmark">Bunstation</span>
        </div>

        <div className="switcher" ref={wrapRef}>
          <button
            ref={triggerRef}
            type="button"
            className="switcher__button"
            aria-haspopup="true"
            aria-expanded={menuOpen}
            aria-controls="app-switcher-menu"
            onClick={toggleMenu}
          >
            <span className="switcher__label">
              {selectedApp ? selectedApp.name : "Apps"}
            </span>
            {selectedApp ? <AppDots app={selectedApp} /> : null}
            <ChevronIcon className="switcher__chevron" />
          </button>

          {menuOpen ? (
            <div className="switcher__menu" id="app-switcher-menu">
              <p className="switcher__heading">Apps</p>
              {apps.length === 0 ? (
                <p className="switcher__empty">
                  No apps yet. Add a GitHub repo to start.
                </p>
              ) : (
                <div className="switcher__list">
                  {apps.map((app) => {
                    const active = inAppView && app.id === selectedAppId;
                    return (
                      <button
                        key={app.id}
                        type="button"
                        className="switcher__item"
                        data-active={active}
                        aria-current={active ? "page" : undefined}
                        onClick={() => chooseApp(app.id)}
                      >
                        <span className="switcher__item-name">{app.name}</span>
                        <AppDots app={app} />
                      </button>
                    );
                  })}
                </div>
              )}

              <button
                type="button"
                className="switcher__new"
                onClick={() => {
                  setMenuOpen(false);
                  onNewApp();
                }}
              >
                <PlusIcon className="switcher__new-icon" />
                New app
              </button>

              <div className="switcher__divider" />

              <p className="switcher__heading">Station</p>
              <div className="switcher__list">
                <button
                  type="button"
                  className="switcher__item"
                  data-active={activityActive}
                  aria-current={activityActive ? "page" : undefined}
                  onClick={() => {
                    setMenuOpen(false);
                    onSelectActivity();
                  }}
                >
                  <span className="switcher__item-name">Activity</span>
                </button>
                <button
                  type="button"
                  className="switcher__item"
                  data-active={cloudflareActive}
                  aria-current={cloudflareActive ? "page" : undefined}
                  aria-label={`Cloudflare. ${
                    cloudflareConnected ? "Connected" : "Not connected"
                  }.`}
                  onClick={() => {
                    setMenuOpen(false);
                    onSelectCloudflare();
                  }}
                >
                  <span className="switcher__item-name">Cloudflare</span>
                  <span
                    className="topbar__dot"
                    data-on={cloudflareConnected}
                    aria-hidden="true"
                  />
                </button>
                <button
                  type="button"
                  className="switcher__item"
                  data-active={githubActive}
                  aria-current={githubActive ? "page" : undefined}
                  aria-label={`GitHub. ${
                    githubConnected ? "Connected" : "Not connected"
                  }.`}
                  onClick={() => {
                    setMenuOpen(false);
                    onSelectGitHub();
                  }}
                >
                  <span className="switcher__item-name">GitHub</span>
                  <span
                    className="topbar__dot"
                    data-on={githubConnected}
                    aria-hidden="true"
                  />
                </button>
                <button
                  type="button"
                  className="switcher__item"
                  data-active={runtimeActive}
                  aria-current={runtimeActive ? "page" : undefined}
                  onClick={() => {
                    setMenuOpen(false);
                    onSelectRuntime();
                  }}
                >
                  <span className="switcher__item-name">Runtime</span>
                </button>
              </div>

              <dl className="switcher__plate">
                <div>
                  <dt>Bun</dt>
                  <dd>{meta ? meta.bunVersion : "..."}</dd>
                </div>
                <div>
                  <dt>Control</dt>
                  <dd>{meta ? `127.0.0.1:${meta.managementPort}` : "..."}</dd>
                </div>
                <div>
                  <dt>Deploy API</dt>
                  <dd>{meta ? `127.0.0.1:${meta.deployPort}` : "..."}</dd>
                </div>
              </dl>
            </div>
          ) : null}
        </div>

        <nav className="topbar__nav" aria-label="Station">
          <button
            type="button"
            className="topbar__link"
            data-active={activityActive}
            aria-current={activityActive ? "page" : undefined}
            onClick={onSelectActivity}
          >
            Activity
          </button>
          <button
            type="button"
            className="topbar__link"
            data-active={cloudflareActive}
            aria-current={cloudflareActive ? "page" : undefined}
            aria-label={`Cloudflare. ${
              cloudflareConnected ? "Connected" : "Not connected"
            }.`}
            onClick={onSelectCloudflare}
          >
            Cloudflare
            <span
              className="topbar__dot"
              data-on={cloudflareConnected}
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            className="topbar__link"
            data-active={githubActive}
            aria-current={githubActive ? "page" : undefined}
            aria-label={`GitHub. ${
              githubConnected ? "Connected" : "Not connected"
            }.`}
            onClick={onSelectGitHub}
          >
            GitHub
            <span
              className="topbar__dot"
              data-on={githubConnected}
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            className="topbar__link"
            data-active={runtimeActive}
            aria-current={runtimeActive ? "page" : undefined}
            onClick={onSelectRuntime}
          >
            Runtime
          </button>
          <button
            type="button"
            className="topbar__new"
            onClick={onNewApp}
            aria-label="New app"
          >
            <PlusIcon />
            <span className="topbar__new-label">New app</span>
          </button>
        </nav>
      </div>
    </header>
  );
}

function AppDots({ app }: { app: AppWithEnvironments }) {
  const stagingRelease =
    app.environments.find((env) => env.name === "staging")?.releaseId ?? null;
  const productionRelease =
    app.environments.find((env) => env.name === "production")?.releaseId ??
    null;

  return (
    <span className="app-dots" aria-hidden="true">
      <span
        className="app-dot app-dot--staging"
        data-on={stagingRelease !== null}
      />
      <span
        className="app-dot app-dot--production"
        data-on={productionRelease !== null}
      />
    </span>
  );
}
