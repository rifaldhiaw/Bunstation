import { useState } from "react";
import type { FormEvent } from "react";
import type { CloudflareStatus } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { useAsyncAction } from "../lib/useAsyncAction.ts";

interface CloudflareConnectFormProps {
  onConnected: (status: CloudflareStatus) => void;
  embedded?: boolean;
}

export function CloudflareConnectForm({
  onConnected,
  embedded = false,
}: CloudflareConnectFormProps) {
  const [connectMode, setConnectMode] = useState<"api" | "token">("api");
  const [apiToken, setApiToken] = useState("");
  const [zoneName, setZoneName] = useState("");
  const [tunnelToken, setTunnelToken] = useState("");
  const action = useAsyncAction<"connect">();
  const { busy } = action;

  async function handleConnect(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    await action.run("connect", async () => {
      const result =
        connectMode === "token"
          ? await api.connectCloudflareToken(tunnelToken.trim())
          : await api.connectCloudflare(apiToken.trim(), zoneName.trim());
      onConnected(result.cloudflare);
      setApiToken("");
      setTunnelToken("");
    });
  }

  return (
    <>
      {action.error ? <ErrorBanner message={action.error} /> : null}
      <form
        className={embedded ? "" : "card max-w-820 p-18 px-20 pb-20"}
        onSubmit={(event) => void handleConnect(event)}
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-18 gap-y-8">
          <div>
            {embedded ? null : (
              <h2 className="section-title">
                {connectMode === "token"
                  ? "Connect a tunnel token"
                  : "Connect a zone"}
              </h2>
            )}
            <p className="section-note">
              {connectMode === "token"
                ? "Paste the token of a tunnel created in Cloudflare Zero Trust. Bunstation runs cloudflared; public hostname rules and DNS stay in Cloudflare."
                : "Create a Cloudflare API token with a Zone policy for this domain (DNS & Zones → DNS: Edit and Zone: Read) and an Account policy (Cloudflare Tunnel: Edit). Add Access: Apps and Policies: Edit if you may want dashboard access later. The domain's nameservers must already point at Cloudflare."}
            </p>
          </div>
        </div>

        <div
          className="env-tabs mt-14"
          role="tablist"
          aria-label="Cloudflare connection mode"
        >
          <button
            type="button"
            role="tab"
            className="env-tab"
            data-active={connectMode === "api"}
            aria-selected={connectMode === "api"}
            onClick={() => {
              setConnectMode("api");
              action.clear();
            }}
          >
            Zone and API token
          </button>
          <button
            type="button"
            role="tab"
            className="env-tab"
            data-active={connectMode === "token"}
            aria-selected={connectMode === "token"}
            onClick={() => {
              setConnectMode("token");
              action.clear();
            }}
          >
            Tunnel token
          </button>
        </div>

        <div className="grid grid-cols-2 gap-14 mt-14 lt-900:grid-cols-1">
          {connectMode === "token" ? (
            <label className="field">
              <span className="field__label">Tunnel token</span>
              <input
                className="field__input"
                type="password"
                value={tunnelToken}
                onChange={(event) => setTunnelToken(event.target.value)}
                placeholder="eyJhIjoi..."
                autoComplete="off"
                required
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <span className="field__hint">
                Zero Trust → Networks → Tunnels → Configure → Token. Stored
                encrypted on the agent and never shown again.
              </span>
            </label>
          ) : (
            <>
              <label className="field">
                <span className="field__label">Cloudflare API token</span>
                <input
                  className="field__input"
                  type="password"
                  value={apiToken}
                  onChange={(event) => setApiToken(event.target.value)}
                  placeholder="Paste the API token"
                  autoComplete="off"
                  required
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <span className="field__hint">
                  Stored encrypted on the agent and never shown again.
                </span>
              </label>

              <label className="field">
                <span className="field__label">Zone name</span>
                <input
                  className="field__input mono"
                  value={zoneName}
                  onChange={(event) => setZoneName(event.target.value)}
                  placeholder="example.com"
                  required
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <span className="field__hint">
                  App <span className="mono">api</span> becomes{" "}
                  <span className="mono">api.example.com</span> and{" "}
                  <span className="mono">api-staging.example.com</span>.
                </span>
              </label>
            </>
          )}
        </div>

        <div className="actions mt-16">
          <button
            type="submit"
            className="btn btn--primary"
            disabled={busy !== null}
          >
            {busy === "connect"
              ? "Connecting..."
              : connectMode === "token"
                ? "Connect tunnel"
                : "Connect Cloudflare"}
          </button>
        </div>

        <p className="body-note mt-14">
          In API mode hostnames live at the zone root or one level under the
          zone so Cloudflare's Universal SSL covers them. In token mode you add
          public hostnames on the tunnel in Cloudflare, pointing at each app
          environment's <span className="mono">127.0.0.1:&lt;port&gt;</span>.
          The dashboard stays on your SSH tunnel; opening it through Cloudflare
          Access is an optional extra you can turn on later from the Cloudflare
          view.
        </p>
      </form>
    </>
  );
}
