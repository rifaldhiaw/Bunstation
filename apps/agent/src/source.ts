import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import type { App } from "@bunstation/shared";

export interface SourceFetchInput {
  app: App;
  ref: string;
  sha: string;
  workDir: string;
  log: (line: string) => void;
  signal: AbortSignal;
}

export interface SourceFetcher {
  fetch(input: SourceFetchInput): Promise<string>;
}

export class DirectorySourceFetcher implements SourceFetcher {
  constructor(private readonly sourceDir: string) {}

  async fetch(input: SourceFetchInput): Promise<string> {
    if (input.signal.aborted) throw new Error("Source fetch aborted");
    const destination = join(input.workDir, "source");
    copyDirectory(this.sourceDir, destination);
    input.log(
      `DEVELOPMENT SOURCE: copied ${this.sourceDir} instead of fetching ${input.app.repoUrl}`,
    );
    return destination;
  }
}

export interface GitHubSourceFetcherOptions {
  token?: string | null;
  baseUrl?: string;
  userAgent?: string;
}

type FetchLike = typeof fetch;

export class GitHubSourceFetcher implements SourceFetcher {
  private readonly token: string | null;
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly fetchImpl: FetchLike;

  constructor(
    options: GitHubSourceFetcherOptions = {},
    fetchImpl: FetchLike = fetch,
  ) {
    this.token = options.token ?? null;
    this.baseUrl = (options.baseUrl ?? "https://codeload.github.com").replace(
      /\/+$/,
      "",
    );
    this.userAgent = options.userAgent ?? "bunstation/0.1.0";
    this.fetchImpl = fetchImpl;
  }

  async fetch(input: SourceFetchInput): Promise<string> {
    if (input.signal.aborted) throw new Error("Source fetch aborted");
    const { owner, repo } = parseGitHubRepo(input.app.repoUrl);
    const url = `${this.baseUrl}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip/${encodeURIComponent(input.sha)}`;

    input.log(`fetching source: ${url}`);
    const headers: Record<string, string> = {
      "user-agent": this.userAgent,
    };
    if (this.token !== null) {
      headers.authorization = `Bearer ${this.token}`;
    }

    const response = await this.fetchImpl(url, {
      headers,
      signal: input.signal,
      redirect: "follow",
    });
    if (!response.ok) {
      let snippet = "";
      try {
        snippet = (await response.text()).replace(/\s+/g, " ").slice(0, 300);
      } catch {
        // ignore body read error
      }
      throw new Error(
        `GitHub source fetch failed: ${response.status} ${response.statusText}${snippet ? ` — ${snippet}` : ""}`,
      );
    }

    const zipPath = join(input.workDir, "source.zip");
    await Bun.write(zipPath, response);
    const zipBytes = statSync(zipPath).size;
    input.log(`downloaded source archive: ${formatBytes(zipBytes)}`);

    const extractDir = join(input.workDir, "extracted");
    mkdirSync(extractDir, { recursive: true });
    await new Bun.Archive(Bun.file(zipPath)).extract(extractDir);
    rmSync(zipPath, { force: true });

    const entries = readdirSync(extractDir, { withFileTypes: true }).filter(
      (entry) => entry.name !== "__MACOSX",
    );
    if (entries.length === 0) {
      throw new Error("GitHub source archive was empty");
    }
    if (entries.length === 1 && entries[0]!.isDirectory()) {
      return join(extractDir, entries[0]!.name);
    }
    return extractDir;
  }
}

function parseGitHubRepo(repoUrl: string): { owner: string; repo: string } {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)$/.exec(repoUrl);
  if (!match) {
    throw new Error(`Unsupported GitHub repo URL: ${repoUrl}`);
  }
  return { owner: match[1]!, repo: match[2]! };
}

function copyDirectory(source: string, destination: string): void {
  let sourceStat;
  try {
    sourceStat = statSync(source);
  } catch {
    throw new Error(`Source directory not found: ${source}`);
  }
  if (!sourceStat.isDirectory()) {
    throw new Error(`Source is not a directory: ${source}`);
  }

  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      copyDirectory(from, to);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      copyFileSync(from, to);
    }
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
