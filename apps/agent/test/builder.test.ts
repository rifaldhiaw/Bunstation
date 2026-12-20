import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SystemdBuilder } from "../src/deploy/builder.ts";
import type { SystemCommandResult } from "../src/lib/command-runner.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

class FakeSystem {
  readonly calls: string[][] = [];
  readonly users = new Map<string, { uid: number; gid: number }>();
  failUseradd = false;
  failChown = false;

  run = (argv: string[]): SystemCommandResult => {
    this.calls.push(argv);
    if (argv[0] === "id") {
      const user = this.users.get(argv[2] ?? "");
      if (!user) return { code: 1, stdout: "", stderr: "" };
      return {
        code: 0,
        stdout: `${argv[1] === "-u" ? user.uid : user.gid}\n`,
        stderr: "",
      };
    }
    if (argv[0] === "useradd") {
      if (this.failUseradd) {
        return { code: 1, stdout: "", stderr: "useradd failed" };
      }
      this.users.set(argv[argv.length - 1]!, { uid: 1001, gid: 1001 });
    }
    if (argv[0] === "chown" && this.failChown) {
      return { code: 1, stdout: "", stderr: "chown failed" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

function createBuilder(
  options: { failUseradd?: boolean; failChown?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-builder-"));
  dirs.push(dir);
  const fake = new FakeSystem();
  fake.failUseradd = options.failUseradd ?? false;
  fake.failChown = options.failChown ?? false;
  const builder = new SystemdBuilder({
    user: "builder",
    homeDir: join(dir, "builder"),
    run: fake.run,
    log: () => {},
  });
  return { dir, fake, builder };
}

describe("SystemdBuilder", () => {
  test("creates the builder user, wraps commands in a capped scope and restores ownership", () => {
    const { dir, fake, builder } = createBuilder();
    const workspace = join(dir, "workspace");
    const releaseDir = join(dir, "release");
    expect(builder.wrap(["bun", "install"])).toEqual([
      "systemd-run",
      "--scope",
      "--quiet",
      "-p",
      "MemoryMax=512M",
      "-p",
      "CPUQuota=50%",
      "--",
      "setpriv",
      "--reuid=1001",
      "--regid=1001",
      "--init-groups",
      "--no-new-privs",
      "--",
      "bun",
      "install",
    ]);
    expect(fake.calls.slice(0, 2).map((call) => call[0])).toEqual([
      "id",
      "useradd",
    ]);
    expect(fake.calls).toContainEqual([
      "chown",
      "-R",
      "1001:1001",
      join(dir, "builder"),
    ]);
    expect(existsSync(join(dir, "builder", "tmp"))).toBe(true);
    expect(existsSync(join(dir, "builder", ".bun", "install", "cache"))).toBe(
      true,
    );

    builder.prepareWorkspace(workspace, () => {});
    expect(fake.calls.at(-1)).toEqual([
      "chown",
      "-R",
      "builder:builder",
      workspace,
    ]);
    builder.prepareReleaseDir(releaseDir, () => {});
    expect(fake.calls.at(-1)).toEqual([
      "chown",
      "-R",
      "builder:builder",
      releaseDir,
    ]);
    builder.finishReleaseDir(releaseDir, () => {});
    expect(fake.calls.at(-1)).toEqual(["chown", "-R", "0:0", releaseDir]);
    expect(builder.env()).toEqual({
      HOME: join(dir, "builder"),
      TMPDIR: join(dir, "builder", "tmp"),
      BUN_INSTALL_CACHE_DIR: join(dir, "builder", ".bun", "install", "cache"),
    });
    expect(builder.describe()).toBe(
      "user builder, scope MemoryMax=512M CPUQuota=50%",
    );
  });

  test("reuses an existing builder user and reports setup failures", () => {
    const { fake, builder } = createBuilder();
    fake.users.set("builder", { uid: 1001, gid: 1001 });
    builder.wrap(["bun", "compile"]);
    expect(fake.calls.some((call) => call[0] === "useradd")).toBe(false);

    const failing = createBuilder({ failUseradd: true });
    expect(() => failing.builder.wrap(["bun", "compile"])).toThrow(
      "create builder user builder failed: useradd failed",
    );
    const chownFail = createBuilder();
    chownFail.builder.wrap(["bun", "compile"]);
    chownFail.fake.failChown = true;
    expect(() =>
      chownFail.builder.prepareWorkspace("/tmp/ws", () => {}),
    ).toThrow("chown -R builder:builder workspace failed: chown failed");
    expect(() =>
      chownFail.builder.finishReleaseDir("/tmp/release", () => {}),
    ).toThrow("chown -R 0:0 release dir failed: chown failed");
  });
});
