import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { formatBytes, parseGitHubRepoUrl, type App } from "@bunstation/shared";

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
  token?: string | null | (() => string | null);
  baseUrl?: string;
  apiBaseUrl?: string;
  userAgent?: string;
}

type FetchLike = typeof fetch;

export class GitHubSourceFetcher implements SourceFetcher {
  private readonly token: () => string | null;
  private readonly baseUrl: string;
  private readonly apiBaseUrl: string;
  private readonly userAgent: string;
  private readonly fetchImpl: FetchLike;

  constructor(
    options: GitHubSourceFetcherOptions = {},
    fetchImpl: FetchLike = fetch,
  ) {
    const token = options.token ?? null;
    this.token = typeof token === "function" ? token : () => token;
    this.baseUrl = (options.baseUrl ?? "https://codeload.github.com").replace(
      /\/+$/,
      "",
    );
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(
      /\/+$/,
      "",
    );
    this.userAgent = options.userAgent ?? "bunstation/0.1.0";
    this.fetchImpl = fetchImpl;
  }

  async fetch(input: SourceFetchInput): Promise<string> {
    if (input.signal.aborted) throw new Error("Source fetch aborted");
    const { owner, repo } = parseGitHubRepo(input.app.repoUrl);
    const repoPath = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const sha = encodeURIComponent(input.sha);
    const token = this.token();
    // The zipball REST API accepts every token type (classic, fine-grained,
    // OAuth, App) and redirects to a signed codeload URL; codeload alone
    // rejects some of them for private repos. Public fetches stay on codeload.
    const url =
      token !== null && token !== ""
        ? `${this.apiBaseUrl}/repos/${repoPath}/zipball/${sha}`
        : `${this.baseUrl}/${repoPath}/zip/${sha}`;

    input.log(`fetching source: ${url}`);
    const headers: Record<string, string> = {
      "user-agent": this.userAgent,
    };
    if (token !== null && token !== "") {
      headers.authorization = `Bearer ${token}`;
      headers.accept = "application/vnd.github+json";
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
  const parsed = parseGitHubRepoUrl(repoUrl);
  if (!parsed) {
    throw new Error(`Unsupported GitHub repo URL: ${repoUrl}`);
  }
  return { owner: parsed.owner, repo: parsed.repo };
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
