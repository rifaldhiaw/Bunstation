import { useEffect, useRef, useState } from "react";
import type { AppWithEnvironments, EnvironmentName } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { environmentTitle, errorMessage } from "../lib/format.ts";
import { appHash } from "../lib/route.ts";

const MAX_VISIBLE_LINES = 1000;

interface LogsSectionProps {
  app: AppWithEnvironments;
  environment: EnvironmentName;
}

type StreamTone = "live" | "queued" | "failed";

export function LogsSection({ app, environment }: LogsSectionProps) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [following, setFollowing] = useState(true);
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let buffered: string[] = [];
    let timer: number | null = null;
    setLines(null);
    setError(null);
    setConnected(false);
    setFollowing(true);

    function flush(): void {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (buffered.length === 0) return;
      const batch = buffered;
      buffered = [];
      setLines((current) => {
        const next = [...(current ?? []), ...batch];
        return next.length > MAX_VISIBLE_LINES
          ? next.slice(next.length - MAX_VISIBLE_LINES)
          : next;
      });
    }

    function enqueue(line: string): void {
      buffered.push(line);
      if (timer === null) timer = window.setTimeout(flush, 50);
    }

    async function streamLogs(): Promise<void> {
      try {
        const iterator = await api.appLogsStream(app.id, environment, {
          signal: controller.signal,
        });
        if (cancelled) return;
        setConnected(true);
        for await (const event of iterator) {
          if (cancelled) break;
          enqueue(event.line);
        }
        if (!cancelled) {
          flush();
          setConnected(false);
          setLines((current) => current ?? []);
        }
      } catch (caught) {
        if (cancelled || controller.signal.aborted) return;
        flush();
        setConnected(false);
        setError(errorMessage(caught));
      }
    }

    void streamLogs();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [app.id, environment]);

  useEffect(() => {
    const pre = preRef.current;
    if (!pre || !following) return;
    pre.scrollTop = pre.scrollHeight;
  }, [lines, following]);

  function toggleFollowing(): void {
    const next = !following;
    setFollowing(next);
    if (next && preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }

  const title = environmentTitle(environment);
  let status: { tone: StreamTone; label: string };
  if (error !== null) {
    status = { tone: "failed", label: "Stream error" };
  } else if (connected) {
    status = { tone: "live", label: "Streaming live" };
  } else if (lines === null) {
    status = { tone: "queued", label: "Connecting" };
  } else {
    status = { tone: "queued", label: "Stream ended" };
  }

  return (
    <section className="sheet-section" aria-labelledby="logs-title">
      <div className="section-head">
        <div>
          <h2 id="logs-title" className="section-title">
            Running logs
          </h2>
          <p className="section-note">
            Stdout and stderr from the release serving {title.toLowerCase()},
            streamed while this tab is open. Build and deploy output stays in
            the Deploys table.
          </p>
        </div>
        <span className="status-inline">
          <span className="lamp" data-tone={status.tone} aria-hidden="true" />
          <span className="status-text" data-tone={status.tone}>
            {status.label}
          </span>
        </span>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-10">
        <div
          className="flex flex-wrap gap-6"
          role="group"
          aria-label="Logs environment"
        >
          {(["staging", "production"] as const).map((name) => (
            <a
              key={name}
              className="app-tab"
              href={appHash(app.id, "logs", name)}
              data-active={environment === name}
              aria-current={environment === name ? "page" : undefined}
            >
              {environmentTitle(name)}
            </a>
          ))}
        </div>
        <button
          type="button"
          className="btn btn--quiet btn--small"
          onClick={toggleFollowing}
        >
          {following ? "Pause scroll" : "Follow live"}
        </button>
      </div>

      {error !== null ? (
        <p className="form-error mt-12" role="alert">
          {error}
        </p>
      ) : null}

      <pre
        ref={preRef}
        className="logs logs--live mt-12"
        aria-label={`${title} runtime logs`}
        onScroll={(event) => {
          const element = event.currentTarget;
          const atBottom =
            element.scrollHeight - element.scrollTop - element.clientHeight <
            28;
          setFollowing(atBottom);
        }}
      >
        {lines === null
          ? connected
            ? `Connected to ${title.toLowerCase()} logs. Waiting for output...`
            : "Connecting to the log stream..."
          : lines.length === 0
            ? `No output from ${title.toLowerCase()} yet. The app writes stdout and stderr here once it runs.`
            : lines.join("\n")}
      </pre>
    </section>
  );
}
