import type { ColorSlot, EnvironmentName } from "@bunstation/shared";
import { newId } from "../lib/ids.ts";
import type { LogEntry, LogListener } from "./logs.ts";

const MAX_LINE_LENGTH = 8000;
const MAX_LOG_LINES = 500;

export interface RuntimeLogTarget {
  appId: string;
  appName: string;
  environment: EnvironmentName;
  slot?: ColorSlot;
}

export type RuntimeLogFollow = (
  target: RuntimeLogTarget,
  onLine: (line: string) => void,
) => () => void;

export interface RuntimeLogServiceOptions {
  follow?: RuntimeLogFollow;
}

interface RuntimeStream {
  entries: LogEntry[];
  listeners: Set<LogListener>;
  stopFollow: (() => void) | null;
}

export class RuntimeLogService {
  /** Scopes SSE ids to this agent run so a restart's ids never collide. */
  readonly epoch = newId();
  private readonly streams = new Map<string, RuntimeStream>();
  private nextId = 1;

  constructor(private readonly options: RuntimeLogServiceOptions = {}) {}

  append(target: RuntimeLogTarget, line: string): void {
    const stored =
      line.length > MAX_LINE_LENGTH ? line.slice(0, MAX_LINE_LENGTH) : line;
    const stream = this.ensureStream(runtimeLogKey(target));
    const entry: LogEntry = { id: this.nextId++, line: stored };
    stream.entries.push(entry);
    if (stream.entries.length > MAX_LOG_LINES) {
      stream.entries.splice(0, stream.entries.length - MAX_LOG_LINES);
    }
    for (const listener of [...stream.listeners]) {
      try {
        listener(entry);
      } catch (error) {
        console.error("[agent] runtime log listener failed", error);
      }
    }
  }

  list(target: RuntimeLogTarget): string[] {
    return this.listEntries(target).map((entry) => entry.line);
  }

  listEntries(
    target: RuntimeLogTarget,
    options: { after?: number } = {},
  ): LogEntry[] {
    const entries = this.streams.get(runtimeLogKey(target))?.entries ?? [];
    if (options.after === undefined) return [...entries];
    const after = options.after;
    return entries.filter((entry) => entry.id > after);
  }

  reset(target: RuntimeLogTarget): void {
    const stream = this.streams.get(runtimeLogKey(target));
    if (stream) stream.entries = [];
  }

  subscribe(target: RuntimeLogTarget, listener: LogListener): () => void {
    const key = runtimeLogKey(target);
    const stream = this.ensureStream(key);
    if (stream.listeners.size === 0 && this.options.follow) {
      // A follow source (journald) has its own history, so drop lines left
      // from an earlier viewer before the source backfills them.
      stream.entries = [];
      try {
        stream.stopFollow = this.options.follow(target, (line) => {
          this.append(target, line);
        });
      } catch (error) {
        stream.stopFollow = null;
        console.error("[agent] failed to follow runtime logs", error);
      }
    }
    stream.listeners.add(listener);
    return () => {
      const current = this.streams.get(key);
      if (!current || !current.listeners.delete(listener)) return;
      if (current.listeners.size === 0) this.stopFollow(current);
    };
  }

  clearApp(appId: string): void {
    const prefix = `${appId}:`;
    for (const [key, stream] of [...this.streams]) {
      if (!key.startsWith(prefix)) continue;
      this.stopFollow(stream);
      this.streams.delete(key);
    }
  }

  shutdown(): void {
    for (const stream of this.streams.values()) {
      this.stopFollow(stream);
    }
  }

  private ensureStream(key: string): RuntimeStream {
    let stream = this.streams.get(key);
    if (!stream) {
      stream = { entries: [], listeners: new Set(), stopFollow: null };
      this.streams.set(key, stream);
    }
    return stream;
  }

  private stopFollow(stream: RuntimeStream): void {
    const stop = stream.stopFollow;
    stream.stopFollow = null;
    if (!stop) return;
    try {
      stop();
    } catch (error) {
      console.error("[agent] failed to stop runtime log follow", error);
    }
  }
}

export function runtimeLogKey(target: RuntimeLogTarget): string {
  const suffix = target.slot === undefined ? "" : `:${target.slot}`;
  return `${target.appId}:${target.environment}${suffix}`;
}
