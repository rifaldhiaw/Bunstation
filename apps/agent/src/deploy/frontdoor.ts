import type { ColorSlot, EnvironmentName } from "@bunstation/shared";
import { staticFileResponse } from "./static-files.ts";

export const COLOR_PORT_OFFSETS: Record<ColorSlot, number> = {
  blue: 10000,
  green: 20000,
};

export function colorPort(port: number, slot: ColorSlot): number {
  return port + COLOR_PORT_OFFSETS[slot];
}

export interface FrontDoorEntry {
  appId: string;
  appName: string;
  environment: EnvironmentName;
  port: number;
  targetPort: number;
}

export interface FrontDoorStaticEntry {
  appId: string;
  appName: string;
  environment: EnvironmentName;
  port: number;
  root: string;
}

type FrontDoorTarget =
  { kind: "port"; port: number } | { kind: "static"; root: string };

export interface FrontDoorOptions {
  log?: (line: string) => void;
}

interface Listener {
  port: number;
  server: ReturnType<typeof Bun.serve>;
}

export class FrontDoor {
  private readonly listeners = new Map<string, Listener>();
  private readonly targets = new Map<string, FrontDoorTarget>();
  private readonly log: (line: string) => void;

  constructor(options: FrontDoorOptions = {}) {
    this.log = options.log ?? ((line: string) => console.log(line));
  }

  route(entry: FrontDoorEntry): void {
    this.setTarget(
      entry,
      { kind: "port", port: entry.targetPort },
      `127.0.0.1:${entry.targetPort}`,
    );
  }

  routeStatic(entry: FrontDoorStaticEntry): void {
    this.setTarget(
      entry,
      { kind: "static", root: entry.root },
      `static ${entry.root}`,
    );
  }

  targetFor(appId: string, environment: EnvironmentName): number | null {
    const target = this.targets.get(frontDoorKey(appId, environment));
    return target?.kind === "port" ? target.port : null;
  }

  staticRootFor(appId: string, environment: EnvironmentName): string | null {
    const target = this.targets.get(frontDoorKey(appId, environment));
    return target?.kind === "static" ? target.root : null;
  }

  async close(appId: string, environment: EnvironmentName): Promise<void> {
    const key = frontDoorKey(appId, environment);
    this.targets.delete(key);
    const listener = this.listeners.get(key);
    if (!listener) return;
    this.listeners.delete(key);
    await listener.server.stop(true);
  }

  async closeApp(appId: string): Promise<void> {
    for (const environment of ["staging", "production"] as const) {
      await this.close(appId, environment);
    }
  }

  async closeAll(): Promise<void> {
    const keys = [...this.listeners.keys()];
    for (const key of keys) {
      const listener = this.listeners.get(key);
      this.listeners.delete(key);
      this.targets.delete(key);
      if (listener) await listener.server.stop(true);
    }
    this.targets.clear();
  }

  private setTarget(
    entry: Omit<FrontDoorEntry, "targetPort">,
    target: FrontDoorTarget,
    description: string,
  ): void {
    const key = frontDoorKey(entry.appId, entry.environment);
    this.targets.set(key, target);
    if (this.listeners.has(key)) return;

    let server: ReturnType<typeof Bun.serve>;
    try {
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: entry.port,
        development: false,
        fetch: (request) => this.forward(key, request),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Cannot listen on 127.0.0.1:${entry.port} for ${entry.appName}/${entry.environment}: ${message}`,
        { cause: error },
      );
    }
    this.listeners.set(key, { port: entry.port, server });
    this.log(
      `FRONT DOOR: 127.0.0.1:${entry.port} -> ${description} (${entry.appName}/${entry.environment})`,
    );
  }

  private async forward(key: string, request: Request): Promise<Response> {
    const target = this.targets.get(key);
    if (target === undefined) {
      return new Response("No active release", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (target.kind === "static") {
      return staticFileResponse(target.root, request);
    }

    const url = new URL(request.url);
    const upstream = `http://127.0.0.1:${target.port}${url.pathname}${url.search}`;
    const headers = new Headers(request.headers);
    headers.set("x-forwarded-host", url.host);
    const init: RequestInit = {
      method: request.method,
      headers,
      redirect: "manual",
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
      const body = await request.arrayBuffer();
      if (body.byteLength > 0) init.body = body;
    }

    try {
      return await fetch(upstream, init);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return new Response(`No active release: ${message}`, {
        status: 502,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
  }
}

function frontDoorKey(appId: string, environment: EnvironmentName): string {
  return `${appId}:${environment}`;
}
