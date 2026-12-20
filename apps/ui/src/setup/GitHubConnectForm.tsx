import { useState } from "react";
import type { FormEvent } from "react";
import type { GitHubStatus } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { useAsyncAction } from "../lib/useAsyncAction.ts";

interface GitHubConnectFormProps {
  onConnected: (status: GitHubStatus) => void;
  embedded?: boolean;
}

export function GitHubConnectForm({
  onConnected,
  embedded = false,
}: GitHubConnectFormProps) {
  const [token, setToken] = useState("");
  const action = useAsyncAction<"connect">();
  const { busy } = action;

  async function handleConnect(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    await action.run("connect", async () => {
      const result = await api.connectGitHub(token.trim());
      onConnected(result.github);
      setToken("");
    });
  }

  return (
    <>
      {action.error ? <ErrorBanner message={action.error} /> : null}
      <form
        className={
          embedded ? "connect-panel connect-panel--embedded" : "connect-panel"
        }
        onSubmit={(event) => void handleConnect(event)}
      >
        <div className="connect-panel__head">
          <div>
            {embedded ? null : (
              <h2 className="section-title">Connect GitHub</h2>
            )}
            <p className="section-note">
              Create a GitHub personal access token that can manage repository
              webhooks. A fine-grained token needs Contents: Read and Webhooks:
              Read and write; a classic token needs{" "}
              <span className="mono">repo</span> and{" "}
              <span className="mono">admin:repo_hook</span>.
            </p>
          </div>
        </div>

        <div className="connect-panel__fields">
          <label className="field">
            <span className="field__label">GitHub token</span>
            <input
              className="field__input"
              type="password"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="ghp_... or github_pat_..."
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
        </div>

        <div className="connect-panel__actions">
          <button
            type="submit"
            className="btn btn--primary"
            disabled={busy !== null}
          >
            {busy === "connect" ? "Connecting..." : "Connect GitHub"}
          </button>
        </div>
      </form>
    </>
  );
}
