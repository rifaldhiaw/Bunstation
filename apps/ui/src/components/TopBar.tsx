import { PlusIcon, StationMark } from "./icons.tsx";
import type { StationSection } from "../lib/route.ts";

interface TopBarProps {
  active: StationSection;
  cloudflareConnected: boolean;
  githubConnected: boolean;
  onNewApp: () => void;
}

interface Destination {
  id: StationSection;
  label: string;
  hash: string;
  dot?: boolean;
  connected?: boolean;
}

export function TopBar({
  active,
  cloudflareConnected,
  githubConnected,
  onNewApp,
}: TopBarProps) {
  const destinations: Destination[] = [
    { id: "apps", label: "Apps", hash: "#/apps" },
    { id: "activity", label: "Activity", hash: "#/activity" },
    { id: "health", label: "Health", hash: "#/health" },
    {
      id: "cloudflare",
      label: "Cloudflare",
      hash: "#/cloudflare",
      dot: true,
      connected: cloudflareConnected,
    },
    {
      id: "github",
      label: "GitHub",
      hash: "#/github",
      dot: true,
      connected: githubConnected,
    },
    { id: "runtime", label: "Runtime", hash: "#/runtime" },
  ];

  return (
    <>
      <header className="topbar">
        <div className="topbar__inner">
          <a className="topbar__brand" href="#/apps">
            <StationMark className="topbar__mark" />
            <span className="topbar__wordmark">Bunstation</span>
          </a>

          <nav className="topbar__nav" aria-label="Station">
            {destinations.map((item) => (
              <DestinationLink
                key={item.id}
                item={item}
                active={active === item.id}
                className="topbar__link"
                dotClassName="topbar__dot"
              />
            ))}
            <button
              type="button"
              className="topbar__new"
              onClick={onNewApp}
              aria-label="New app"
            >
              <PlusIcon />
              <span>New app</span>
            </button>
          </nav>
        </div>
      </header>

      <nav className="tabbar" aria-label="Station">
        {destinations.map((item) => (
          <DestinationLink
            key={item.id}
            item={item}
            active={active === item.id}
            className="tabbar__link"
            dotClassName="tabbar__dot"
          />
        ))}
      </nav>
    </>
  );
}

function DestinationLink({
  item,
  active,
  className,
  dotClassName,
}: {
  item: Destination;
  active: boolean;
  className: string;
  dotClassName: string;
}) {
  const ariaLabel = item.dot
    ? `${item.label}. ${item.connected ? "Connected" : "Not connected"}.`
    : undefined;

  return (
    <a
      className={className}
      href={item.hash}
      data-active={active}
      aria-current={active ? "page" : undefined}
      aria-label={ariaLabel}
    >
      <span className="nav-label">{item.label}</span>
      {item.dot ? (
        <span
          className={dotClassName}
          data-on={item.connected}
          aria-hidden="true"
        />
      ) : null}
    </a>
  );
}
