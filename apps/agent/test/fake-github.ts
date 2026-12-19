export interface FakeHook {
  id: number;
  active: boolean;
  events: string[];
  config: {
    url: string;
    content_type: string;
    secret: string;
    insecure_ssl: string;
  };
}

export interface FakeRequest {
  method: string;
  path: string;
  body: unknown;
  headers: Headers;
}

export class FakeGitHubApi {
  user = "alice";
  nextId = 500;
  readonly hooks = new Map<string, FakeHook[]>();
  readonly requests: FakeRequest[] = [];
  readonly failures: Array<{
    method: string;
    pathIncludes: string;
    status: number;
    message: string;
  }> = [];

  readonly fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname;
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as unknown)
        : null;
    this.requests.push({ method, path, body, headers });

    if (headers.get("authorization") !== "Bearer good-token") {
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    const failure = this.failures.find(
      (item) => item.method === method && path.includes(item.pathIncludes),
    );
    if (failure) {
      return Response.json(
        { message: failure.message },
        { status: failure.status },
      );
    }
    if (method === "GET" && path === "/user") {
      return Response.json({ login: this.user });
    }

    const match = /^\/repos\/([^/]+)\/([^/]+)\/hooks(?:\/(\d+))?$/.exec(path);
    if (!match) {
      return Response.json({ message: "Not Found" }, { status: 404 });
    }
    const repo = `${match[1]!}/${match[2]!}`;
    const hookId = match[3] === undefined ? null : Number(match[3]);
    const list = this.hooks.get(repo) ?? [];

    if (method === "GET" && hookId === null) {
      return Response.json(list);
    }
    if (method === "POST" && hookId === null) {
      const payload = body as Omit<FakeHook, "id">;
      const hook: FakeHook = {
        ...payload,
        id: this.nextId++,
        config: { ...payload.config },
      };
      this.hooks.set(repo, [...list, hook]);
      return Response.json(hook, { status: 201 });
    }
    if (method === "PATCH" && hookId !== null) {
      const index = list.findIndex((hook) => hook.id === hookId);
      if (index < 0) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      const payload = body as Omit<FakeHook, "id">;
      const updated: FakeHook = {
        ...payload,
        id: hookId,
        config: { ...payload.config },
      };
      const next = [...list];
      next[index] = updated;
      this.hooks.set(repo, next);
      return Response.json(updated);
    }
    if (method === "DELETE" && hookId !== null) {
      const index = list.findIndex((hook) => hook.id === hookId);
      if (index < 0) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      this.hooks.set(
        repo,
        list.filter((hook) => hook.id !== hookId),
      );
      return new Response(null, { status: 204 });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };

  hooksFor(repo: string): FakeHook[] {
    return this.hooks.get(repo) ?? [];
  }

  findHook(repo: string, hookId: number): FakeHook | undefined {
    return this.hooksFor(repo).find((hook) => hook.id === hookId);
  }

  addHook(repo: string, url: string, id: number): FakeHook {
    const hook: FakeHook = {
      id,
      active: true,
      events: ["push"],
      config: {
        url,
        content_type: "json",
        secret: "existing-secret",
        insecure_ssl: "0",
      },
    };
    this.hooks.set(repo, [...this.hooksFor(repo), hook]);
    return hook;
  }

  removeHook(repo: string, hookId: number): void {
    this.hooks.set(
      repo,
      this.hooksFor(repo).filter((hook) => hook.id !== hookId),
    );
  }

  hookCount(): number {
    let count = 0;
    for (const list of this.hooks.values()) count += list.length;
    return count;
  }
}
