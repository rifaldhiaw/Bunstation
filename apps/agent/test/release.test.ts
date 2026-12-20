import { describe, expect, test } from "bun:test";
import {
  bumpVersion,
  extractVersion,
  latestTagVersion,
  main,
  parseReleaseArgs,
  parseVersion,
  planRelease,
  ReleaseError,
  replaceVersion,
  type ReleaseIo,
  type ReleaseResult,
} from "../../../scripts/release.ts";

const VERSION_FILE = "apps/agent/src/lib/version.ts";
const VERSION_SOURCE =
  'export const AGENT_NAME = "bunstation";\nexport const AGENT_VERSION = "0.1.13";\n';

interface FakeIoOptions {
  branch?: string;
  status?: string;
  content?: string | null;
  tags?: string[];
  remoteTags?: string[];
  run?: (argv: string[]) => ReleaseResult | undefined;
}

function createFakeIo(options: FakeIoOptions = {}) {
  const runs: string[][] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  let content =
    options.content === undefined ? VERSION_SOURCE : options.content;
  const branch = options.branch ?? "main";
  const status = options.status ?? "";
  const tags = options.tags ?? ["v0.1.14"];
  const remoteTags = options.remoteTags ?? [];
  const io: ReleaseIo = {
    async run(argv) {
      runs.push(argv);
      const custom = options.run?.(argv);
      if (custom !== undefined) return custom;
      const joined = argv.join(" ");
      if (argv[0] === "bun") {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (joined === "git rev-parse --abbrev-ref HEAD") {
        return { code: 0, stdout: `${branch}\n`, stderr: "" };
      }
      if (joined === "git status --porcelain") {
        return { code: 0, stdout: status, stderr: "" };
      }
      if (joined === "git tag --list v*") {
        return {
          code: 0,
          stdout: tags.map((tag) => `${tag}\n`).join(""),
          stderr: "",
        };
      }
      if (
        argv[0] === "git" &&
        argv[1] === "ls-remote" &&
        argv[2] === "--tags" &&
        argv[3] === "origin"
      ) {
        const ref = argv[4] ?? "";
        const tag = ref.replace(/^refs\/tags\//, "");
        return {
          code: 0,
          stdout: remoteTags.includes(tag) ? `${"b".repeat(40)}\t${ref}\n` : "",
          stderr: "",
        };
      }
      if (
        argv[0] === "git" &&
        (argv[1] === "add" ||
          argv[1] === "commit" ||
          argv[1] === "tag" ||
          argv[1] === "push")
      ) {
        return { code: 0, stdout: "", stderr: "" };
      }
      return {
        code: 1,
        stdout: "",
        stderr: `unexpected command: ${joined}`,
      };
    },
    async readFile(path) {
      if (path !== VERSION_FILE) {
        throw new Error(`unexpected read: ${path}`);
      }
      if (content === null) throw new Error("ENOENT: no such file");
      return content;
    },
    async writeFile(path, next) {
      if (path !== VERSION_FILE) {
        throw new Error(`unexpected write: ${path}`);
      }
      content = next;
    },
    log(line) {
      logs.push(line);
    },
    error(line) {
      errors.push(line);
    },
  };
  return { io, runs, logs, errors, content: () => content };
}

function errorFrom(action: () => unknown): ReleaseError {
  try {
    action();
  } catch (error) {
    if (error instanceof ReleaseError) return error;
    throw error;
  }
  throw new Error("expected a ReleaseError");
}

describe("release version helpers", () => {
  test("parses and bumps semver versions", () => {
    expect(parseVersion("0.1.13")).toEqual([0, 1, 13]);
    expect(parseVersion("v0.1.13")).toBeNull();
    expect(parseVersion("01.2.3")).toBeNull();
    expect(bumpVersion("0.1.13", "patch")).toBe("0.1.14");
    expect(bumpVersion("0.1.13", "minor")).toBe("0.2.0");
    expect(bumpVersion("0.1.13", "major")).toBe("1.0.0");
  });

  test("finds the latest v* tag numerically", () => {
    expect(latestTagVersion([])).toBeNull();
    expect(latestTagVersion(["nightly", "v0.1", "v0.1.10-rc.1"])).toBeNull();
    expect(latestTagVersion(["v0.1.9", "v0.1.10", "v0.2.0"])).toBe("0.2.0");
  });

  test("reads and replaces AGENT_VERSION", () => {
    expect(extractVersion(VERSION_SOURCE)).toBe("0.1.13");
    const updated = replaceVersion(VERSION_SOURCE, "0.1.15");
    expect(updated).toContain('AGENT_NAME = "bunstation"');
    expect(updated).toContain('AGENT_VERSION = "0.1.15"');
    expect(extractVersion(updated)).toBe("0.1.15");
    expect(() => extractVersion("export const OTHER = 1;")).toThrow(
      ReleaseError,
    );
    expect(() => replaceVersion("export const OTHER = 1;", "0.1.15")).toThrow(
      ReleaseError,
    );
  });

  test("plans the next version from the higher of file and latest tag", () => {
    expect(
      planRelease("0.1.13", ["v0.1.14"], { bump: "patch", version: null }),
    ).toEqual({
      current: "0.1.13",
      base: "0.1.14",
      version: "0.1.15",
      tag: "v0.1.15",
      bump: "patch",
    });
    expect(
      planRelease("0.2.0", ["v0.1.14"], { bump: "minor", version: null }),
    ).toEqual({
      current: "0.2.0",
      base: "0.2.0",
      version: "0.3.0",
      tag: "v0.3.0",
      bump: "minor",
    });
    expect(
      planRelease("0.1.13", ["v0.1.14"], {
        bump: "patch",
        version: "1.0.0",
      }),
    ).toEqual({
      current: "0.1.13",
      base: "0.1.14",
      version: "1.0.0",
      tag: "v1.0.0",
      bump: null,
    });
    expect(
      errorFrom(() =>
        planRelease("0.1.13", ["v0.1.14"], {
          bump: "patch",
          version: "0.1.14",
        }),
      ).exitCode,
    ).toBe(2);
  });
});

describe("bunstation release arguments", () => {
  test("parses bump, version, flags and help", () => {
    expect(parseReleaseArgs([])).toEqual({
      help: false,
      bump: "patch",
      version: null,
      dryRun: false,
      skipChecks: false,
    });
    expect(parseReleaseArgs(["minor", "--dry-run", "--skip-checks"])).toEqual({
      help: false,
      bump: "minor",
      version: null,
      dryRun: true,
      skipChecks: true,
    });
    expect(parseReleaseArgs(["v1.2.3"]).version).toBe("1.2.3");
    expect(parseReleaseArgs(["1.2.3"]).version).toBe("1.2.3");
    expect(parseReleaseArgs(["-h"]).help).toBe(true);
    expect(parseReleaseArgs(["--help"]).help).toBe(true);
  });

  test("rejects bad arguments", () => {
    expect(errorFrom(() => parseReleaseArgs(["--nope"])).exitCode).toBe(2);
    expect(errorFrom(() => parseReleaseArgs(["patch", "minor"])).exitCode).toBe(
      2,
    );
    expect(errorFrom(() => parseReleaseArgs(["next"])).exitCode).toBe(2);
    expect(errorFrom(() => parseReleaseArgs(["v1.2"])).exitCode).toBe(2);
  });
});

describe("bunstation release flow", () => {
  test("bumps, checks, commits, tags and pushes main then the tag", async () => {
    const fake = createFakeIo({ tags: ["v0.1.13", "v0.1.14"] });
    expect(await main([], fake.io)).toBe(0);
    expect(fake.errors).toEqual([]);
    expect(fake.content()).toContain('AGENT_VERSION = "0.1.15"');
    expect(fake.content()).toContain('AGENT_NAME = "bunstation"');
    expect(fake.runs).toEqual([
      ["git", "rev-parse", "--abbrev-ref", "HEAD"],
      ["git", "status", "--porcelain"],
      ["git", "tag", "--list", "v*"],
      ["git", "ls-remote", "--tags", "origin", "refs/tags/v0.1.15"],
      ["bun", "fmt", "--check"],
      ["bun", "check", "--no-script"],
      ["bun", "lint"],
      ["bun", "test"],
      ["git", "add", "apps/agent/src/lib/version.ts"],
      ["git", "commit", "-m", "dev: release v0.1.15"],
      ["git", "tag", "v0.1.15"],
      ["git", "push", "origin", "main"],
      ["git", "push", "origin", "v0.1.15"],
    ]);
    expect(fake.logs.join("\n")).toContain(
      "Current version 0.1.13 (latest tag v0.1.14)",
    );
    expect(fake.logs.join("\n")).toContain("Next version 0.1.15 (patch)");
    expect(fake.logs.join("\n")).toContain("Released v0.1.15");
  });

  test("supports explicit versions and --skip-checks", async () => {
    const fake = createFakeIo({ tags: ["v0.1.14"] });
    expect(await main(["0.2.0", "--skip-checks"], fake.io)).toBe(0);
    expect(fake.content()).toContain('AGENT_VERSION = "0.2.0"');
    expect(fake.logs.join("\n")).toContain("Skipping checks (--skip-checks)");
    expect(fake.runs.some((argv) => argv[0] === "bun")).toBe(false);
    expect(fake.runs).toContainEqual([
      "git",
      "commit",
      "-m",
      "dev: release v0.2.0",
    ]);
    expect(fake.runs).toContainEqual(["git", "tag", "v0.2.0"]);
    expect(fake.runs).toContainEqual(["git", "push", "origin", "v0.2.0"]);
  });

  test("--dry-run changes nothing", async () => {
    const fake = createFakeIo({ tags: ["v0.1.14"] });
    expect(await main(["--dry-run"], fake.io)).toBe(0);
    expect(fake.content()).toBe(VERSION_SOURCE);
    expect(fake.runs.map((argv) => argv.join(" "))).toEqual([
      "git rev-parse --abbrev-ref HEAD",
      "git status --porcelain",
      "git tag --list v*",
      "git ls-remote --tags origin refs/tags/v0.1.15",
    ]);
    expect(fake.logs.join("\n")).toContain("Dry run: would update");
    expect(fake.logs.join("\n")).toContain("tag v0.1.15");
  });

  test("refuses a dirty tree or a non-main branch", async () => {
    const dirty = createFakeIo({ status: " M README.md\n" });
    expect(await main([], dirty.io)).toBe(1);
    expect(dirty.errors.join("\n")).toContain("Working tree is not clean");
    expect(dirty.content()).toBe(VERSION_SOURCE);
    expect(dirty.runs.map((argv) => argv.join(" "))).toEqual([
      "git rev-parse --abbrev-ref HEAD",
      "git status --porcelain",
    ]);

    const branch = createFakeIo({ branch: "feature" });
    expect(await main([], branch.io)).toBe(1);
    expect(branch.errors.join("\n")).toContain("Releases are tagged from main");
    expect(branch.content()).toBe(VERSION_SOURCE);
    expect(branch.runs).toEqual([["git", "rev-parse", "--abbrev-ref", "HEAD"]]);
  });

  test("refuses a tag on origin or a failed remote check", async () => {
    const exists = createFakeIo({
      tags: ["v0.1.14"],
      remoteTags: ["v0.1.15"],
    });
    expect(await main([], exists.io)).toBe(1);
    expect(exists.errors.join("\n")).toContain(
      "Tag v0.1.15 already exists on origin",
    );
    expect(exists.content()).toBe(VERSION_SOURCE);

    const failed = createFakeIo({
      tags: ["v0.1.14"],
      run: (argv) =>
        argv[1] === "ls-remote"
          ? { code: 128, stdout: "", stderr: "fatal: no network" }
          : undefined,
    });
    expect(await main([], failed.io)).toBe(1);
    expect(failed.errors.join("\n")).toContain(
      "Could not check origin for v0.1.15",
    );
    expect(failed.errors.join("\n")).toContain("fatal: no network");
    expect(failed.content()).toBe(VERSION_SOURCE);
  });

  test("stops before writing when a check fails", async () => {
    const fake = createFakeIo({
      tags: ["v0.1.14"],
      run: (argv) =>
        argv[0] === "bun" && argv[1] === "lint"
          ? { code: 1, stdout: "", stderr: "lint problems" }
          : undefined,
    });
    expect(await main([], fake.io)).toBe(1);
    expect(fake.errors.join("\n")).toContain("Checks failed: bun lint");
    expect(fake.errors.join("\n")).toContain("lint problems");
    expect(fake.content()).toBe(VERSION_SOURCE);
    expect(fake.runs.map((argv) => argv.join(" "))).toEqual([
      "git rev-parse --abbrev-ref HEAD",
      "git status --porcelain",
      "git tag --list v*",
      "git ls-remote --tags origin refs/tags/v0.1.15",
      "bun fmt --check",
      "bun check --no-script",
      "bun lint",
    ]);
  });

  test("explains how to recover when a push fails", async () => {
    const branchFails = createFakeIo({
      tags: ["v0.1.14"],
      run: (argv) =>
        argv[1] === "push" && argv[3] === "main"
          ? { code: 1, stdout: "", stderr: "rejected (non-fast-forward)" }
          : undefined,
    });
    expect(await main(["--skip-checks"], branchFails.io)).toBe(1);
    expect(branchFails.errors.join("\n")).toContain("Pushed nothing");
    expect(branchFails.errors.join("\n")).toContain(
      "git push origin main && git push origin v0.1.15",
    );
    expect(
      branchFails.runs.some(
        (argv) => argv[1] === "push" && argv[3] === "v0.1.15",
      ),
    ).toBe(false);

    const tagFails = createFakeIo({
      tags: ["v0.1.14"],
      run: (argv) =>
        argv[1] === "push" && argv[3] === "v0.1.15"
          ? { code: 1, stdout: "", stderr: "remote rejected" }
          : undefined,
    });
    expect(await main(["--skip-checks"], tagFails.io)).toBe(1);
    expect(tagFails.errors.join("\n")).toContain("main was pushed");
    expect(tagFails.errors.join("\n")).toContain("git push origin v0.1.15");
  });

  test("reports unreadable version files, help and bad arguments", async () => {
    const unreadable = createFakeIo({ content: null });
    expect(await main([], unreadable.io)).toBe(1);
    expect(unreadable.errors.join("\n")).toContain(
      "Could not read apps/agent/src/lib/version.ts",
    );

    const help = createFakeIo();
    expect(await main(["--help"], help.io)).toBe(0);
    expect(help.logs.join("\n")).toContain("Usage: bun run release");
    expect(help.runs).toEqual([]);

    const bad = createFakeIo();
    expect(await main(["--nope"], bad.io)).toBe(2);
    expect(bad.errors.join("\n")).toContain("Unknown option: --nope");
    expect(bad.runs).toEqual([]);
  });
});
