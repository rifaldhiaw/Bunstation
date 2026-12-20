export const VERSION_FILE = "apps/agent/src/lib/version.ts";

export const RELEASE_USAGE = `Usage: bun run release [patch|minor|major|<version>] [options]

Bump the agent version, commit it, tag v<version> and push main + the tag to
origin. Pushing the tag runs .github/workflows/release.yml, which builds and
publishes bunstation-linux-{x64,arm64}.aot and SHA256SUMS.

Arguments:
  patch|minor|major  Bump from the higher of the version file and latest v* tag
                     (default: patch)
  <version>          Set an explicit version, e.g. 0.2.0 or v0.2.0

Options:
  --dry-run          Show the release plan without changing anything
  --skip-checks      Skip bun fmt --check, bun check, bun lint and bun test
  -h, --help         Show this help`;

export type Bump = "patch" | "minor" | "major";

export type Version = [number, number, number];

export interface ReleaseArgs {
  help: boolean;
  bump: Bump;
  version: string | null;
  dryRun: boolean;
  skipChecks: boolean;
}

export interface ReleaseResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ReleaseIo {
  run(argv: string[]): Promise<ReleaseResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  log(line: string): void;
  error(line: string): void;
}

export class ReleaseError extends Error {
  constructor(
    message: string,
    public readonly exitCode = 1,
  ) {
    super(message);
    this.name = "ReleaseError";
  }
}

const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const AGENT_VERSION_RE = /export const AGENT_VERSION = "([^"]+)";/;

const CHECK_COMMANDS: string[][] = [
  ["bun", "fmt", "--check"],
  ["bun", "check", "--no-script"],
  ["bun", "lint"],
  ["bun", "test"],
];

export function parseVersion(value: string): Version | null {
  const match = VERSION_RE.exec(value);
  if (match === null) return null;
  return [Number(match[1]!), Number(match[2]!), Number(match[3]!)];
}

export function formatVersion(version: Version): string {
  return version.join(".");
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === null) throw new ReleaseError(`Invalid version: ${a}`, 2);
  if (right === null) throw new ReleaseError(`Invalid version: ${b}`, 2);
  for (let index = 0; index < 3; index++) {
    if (left[index]! !== right[index]!) {
      return left[index]! < right[index]! ? -1 : 1;
    }
  }
  return 0;
}

export function bumpVersion(current: string, bump: Bump): string {
  const parsed = parseVersion(current);
  if (parsed === null) {
    throw new ReleaseError(`Invalid version: ${current}`, 2);
  }
  const [major, minor, patch] = parsed;
  if (bump === "major") return formatVersion([major + 1, 0, 0]);
  if (bump === "minor") return formatVersion([major, minor + 1, 0]);
  return formatVersion([major, minor, patch + 1]);
}

export function parseReleaseArgs(argv: string[]): ReleaseArgs {
  const parsed: ReleaseArgs = {
    help: false,
    bump: "patch",
    version: null,
    dryRun: false,
    skipChecks: false,
  };
  let choiceSet = false;
  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      return parsed;
    }
    if (arg === "--dry-run") {
      parsed.dryRun = true;
      continue;
    }
    if (arg === "--skip-checks") {
      parsed.skipChecks = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new ReleaseError(`Unknown option: ${arg}`, 2);
    }
    if (arg === "patch" || arg === "minor" || arg === "major") {
      if (choiceSet) {
        throw new ReleaseError("Pass only one bump or version", 2);
      }
      parsed.bump = arg;
      choiceSet = true;
      continue;
    }
    const explicit = arg.startsWith("v") ? arg.slice(1) : arg;
    if (parseVersion(explicit) !== null) {
      if (choiceSet) {
        throw new ReleaseError("Pass only one bump or version", 2);
      }
      parsed.version = explicit;
      choiceSet = true;
      continue;
    }
    throw new ReleaseError(
      `Expected patch, minor, major or a version like 0.2.0 (got ${arg})`,
      2,
    );
  }
  return parsed;
}

export function latestTagVersion(tags: string[]): string | null {
  let latest: string | null = null;
  for (const tag of tags) {
    if (!tag.startsWith("v")) continue;
    const version = tag.slice(1);
    if (parseVersion(version) === null) continue;
    if (latest === null || compareVersions(version, latest) > 0) {
      latest = version;
    }
  }
  return latest;
}

export function extractVersion(content: string): string {
  const match = AGENT_VERSION_RE.exec(content);
  if (match === null || parseVersion(match[1]!) === null) {
    throw new ReleaseError(`Could not read AGENT_VERSION from ${VERSION_FILE}`);
  }
  return match[1]!;
}

export function replaceVersion(content: string, version: string): string {
  if (!AGENT_VERSION_RE.test(content)) {
    throw new ReleaseError(`Could not find AGENT_VERSION in ${VERSION_FILE}`);
  }
  return content.replace(
    AGENT_VERSION_RE,
    `export const AGENT_VERSION = "${version}";`,
  );
}

export interface ReleasePlan {
  current: string;
  base: string;
  version: string;
  tag: string;
  bump: Bump | null;
}

export function planRelease(
  current: string,
  tags: string[],
  args: Pick<ReleaseArgs, "bump" | "version">,
): ReleasePlan {
  if (parseVersion(current) === null) {
    throw new ReleaseError(`Invalid version in ${VERSION_FILE}: ${current}`, 1);
  }
  const latestTag = latestTagVersion(tags);
  const base =
    latestTag !== null && compareVersions(latestTag, current) > 0
      ? latestTag
      : current;
  if (args.version !== null) {
    if (compareVersions(args.version, base) <= 0) {
      throw new ReleaseError(
        `Version ${args.version} must be greater than ${base} (version file ${current}, latest tag ${latestTag === null ? "none" : `v${latestTag}`})`,
        2,
      );
    }
    return {
      current,
      base,
      version: args.version,
      tag: `v${args.version}`,
      bump: null,
    };
  }
  const version = bumpVersion(base, args.bump);
  return { current, base, version, tag: `v${version}`, bump: args.bump };
}

export function releaseCommitMessage(version: string): string {
  return `dev: release v${version}`;
}

async function runGit(io: ReleaseIo, args: string[]): Promise<ReleaseResult> {
  const result = await io.run(["git", ...args]);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new ReleaseError(
      `git ${args.join(" ")} failed${
        detail === "" ? ` (exit ${result.code})` : `: ${detail}`
      }`,
    );
  }
  return result;
}

async function runChecks(io: ReleaseIo): Promise<void> {
  for (const argv of CHECK_COMMANDS) {
    const command = argv.join(" ");
    io.log(`Running ${command}`);
    const result = await io.run(argv);
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new ReleaseError(
        `Checks failed: ${command}${
          detail === "" ? ` (exit ${result.code})` : `\n${detail}`
        }`,
      );
    }
  }
}

async function push(io: ReleaseIo, ref: string): Promise<ReleaseResult> {
  return io.run(["git", "push", "origin", ref]);
}

export async function main(
  argv: string[],
  io: ReleaseIo = createIo(),
): Promise<number> {
  try {
    const args = parseReleaseArgs(argv);
    if (args.help) {
      io.log(RELEASE_USAGE);
      return 0;
    }

    const branchResult = await runGit(io, [
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    const branch = branchResult.stdout.trim();
    if (branch !== "main") {
      throw new ReleaseError(
        `Releases are tagged from main (currently on ${
          branch === "" ? "unknown" : branch
        }); switch to main first.`,
      );
    }

    const status = await runGit(io, ["status", "--porcelain"]);
    if (status.stdout.trim() !== "") {
      throw new ReleaseError(
        `Working tree is not clean; commit or stash changes first:\n${status.stdout.trim()}`,
      );
    }

    let content: string;
    try {
      content = await io.readFile(VERSION_FILE);
    } catch (error) {
      throw new ReleaseError(
        `Could not read ${VERSION_FILE}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const current = extractVersion(content);

    const tagsResult = await runGit(io, ["tag", "--list", "v*"]);
    const tags = tagsResult.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const plan = planRelease(current, tags, args);

    const remote = await io.run([
      "git",
      "ls-remote",
      "--tags",
      "origin",
      `refs/tags/${plan.tag}`,
    ]);
    if (remote.code !== 0) {
      const detail = (remote.stderr || remote.stdout).trim();
      throw new ReleaseError(
        `Could not check origin for ${plan.tag}${
          detail === "" ? ` (exit ${remote.code})` : `: ${detail}`
        }`,
      );
    }
    if (remote.stdout.trim() !== "") {
      throw new ReleaseError(`Tag ${plan.tag} already exists on origin.`);
    }

    io.log(
      `Current version ${plan.current}${
        plan.base === plan.current ? "" : ` (latest tag v${plan.base})`
      }`,
    );
    io.log(
      `Next version ${plan.version}${
        plan.bump === null ? " (explicit)" : ` (${plan.bump})`
      }`,
    );
    const message = releaseCommitMessage(plan.version);
    if (args.dryRun) {
      io.log(
        `Dry run: would update ${VERSION_FILE}, commit "${message}", tag ${plan.tag} and push main + ${plan.tag} to origin.`,
      );
      return 0;
    }

    if (args.skipChecks) {
      io.log("Skipping checks (--skip-checks)");
    } else {
      await runChecks(io);
    }

    const updated = replaceVersion(content, plan.version);
    try {
      await io.writeFile(VERSION_FILE, updated);
    } catch (error) {
      throw new ReleaseError(
        `Could not write ${VERSION_FILE}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    await runGit(io, ["add", VERSION_FILE]);
    await runGit(io, ["commit", "-m", message]);
    io.log(`Committed "${message}"`);
    await runGit(io, ["tag", plan.tag]);
    io.log(`Tagged ${plan.tag}`);

    const branchPush = await push(io, "main");
    if (branchPush.code !== 0) {
      const detail = (branchPush.stderr || branchPush.stdout).trim();
      throw new ReleaseError(
        `Pushed nothing: git push origin main failed${
          detail === "" ? ` (exit ${branchPush.code})` : `: ${detail}`
        }\nCommit "${message}" and tag ${plan.tag} are local. Retry with git push origin main && git push origin ${plan.tag}.`,
      );
    }
    const tagPush = await push(io, plan.tag);
    if (tagPush.code !== 0) {
      const detail = (tagPush.stderr || tagPush.stdout).trim();
      throw new ReleaseError(
        `main was pushed, but git push origin ${plan.tag} failed${
          detail === "" ? ` (exit ${tagPush.code})` : `: ${detail}`
        }\nRetry with git push origin ${plan.tag} to trigger the release workflow.`,
      );
    }
    io.log(
      `Released v${plan.version}: pushed main and ${plan.tag} to origin. GitHub Actions will build and publish the release artifacts.`,
    );
    return 0;
  } catch (error) {
    if (error instanceof ReleaseError) {
      io.error(error.message);
      return error.exitCode;
    }
    io.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

export function createIo(): ReleaseIo {
  return {
    async run(argv) {
      try {
        const proc = Bun.spawn({
          cmd: argv,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        return { code: code ?? 1, stdout, stderr };
      } catch (error) {
        return {
          code: 127,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async readFile(path) {
      return Bun.file(path).text();
    },
    async writeFile(path, content) {
      await Bun.write(path, content);
    },
    log(line) {
      console.log(line);
    },
    error(line) {
      console.error(line);
    },
  };
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
