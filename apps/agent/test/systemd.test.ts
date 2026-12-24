import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppWithEnvironments } from "@bunstation/shared";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import type { RunSpec } from "../src/deploy/supervisor.ts";
import type { SystemCommandResult } from "../src/lib/command-runner.ts";
import {
  appUserName,
  journalCommand,
  SystemdCloudflared,
  SystemdSupervisor,
} from "../src/deploy/systemd.ts";

class FakeSystem {
  readonly calls: string[][] = [];
  readonly users = new Set<string>();
  active = false;
  failRestart = false;

  run = (argv: string[]): SystemCommandResult => {
    this.calls.push(argv);
    if (argv[0] === "id") {
      return this.users.has(argv[2]!)
        ? { code: 0, stdout: "1000\n", stderr: "" }
        : { code: 1, stdout: "", stderr: "" };
    }
    if (argv[0] === "useradd") {
      this.users.add(argv[argv.length - 1]!);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "systemctl") {
      if (argv[1] === "is-active") {
        return { code: this.active ? 0 : 3, stdout: "", stderr: "" };
      }
      if (argv[1] === "restart") {
        if (this.failRestart) {
          return { code: 1, stdout: "", stderr: "restart failed" };
        }
        this.active = true;
      }
      if (argv[1] === "disable") this.active = false;
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(prefix = "bunstation-systemd-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeMemory(unitDir: string, bytes: number): void {
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(unitDir, "memory.current"), `${bytes}\n`);
}

function createRunSpec(
  dir: string,
  extra: Record<string, unknown> = {},
): { spec: RunSpec; app: AppWithEnvironments } {
  const db = openDatabase(":memory:");
  const apps = new AppService(db, { portStart: 25000, portEnd: 25099 });
  const app = apps.create({
    name: "api",
    repoUrl: "https://github.com/acme/api",
    ...extra,
  });
  const environment = app.environments.find((env) => env.name === "staging")!;
  db.close();
  return {
    app,
    spec: {
      app,
      environment,
      release: {
        id: "release-1",
        appId: app.id,
        gitSha: "a".repeat(40),
        gitRef: "refs/heads/main",
        bunVersion: "1.5.0",
        artifactPath: join(dir, "releases", "release-1", "app", "server.ts"),
        artifactKind: "source",
        startScript: false,
        artifactBytes: 1234,
        createdAt: "2026-12-19T00:00:00.000Z",
      },
      port: environment.port,
      dataDir: join(dir, "apps", "api", "data"),
      envDir: join(dir, "apps", "api", "env"),
      bunPath: "/opt/bun/versions/1.5.0/bun",
      extraEnv: { LOG_LEVEL: "debug", PORT: "9999" },
      bunfigPath: null,
      publicDir: null,
      workingDir: join(dir, "releases", "release-1", "app"),
      appRoot: join(dir, "releases", "release-1", "app"),
    },
  };
}

describe("SystemdSupervisor", () => {
  test("writes a sandboxed unit and env file, creates the app user and manages the unit", async () => {
    const dir = makeDir();
    const fake = new FakeSystem();
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      run: fake.run,
    });
    const { spec, app } = createRunSpec(dir);
    await supervisor.start(spec, {
      log: () => {},
      signal: new AbortController().signal,
    });

    const unitPath = join(dir, "systemd", "bunstation-app-api-staging.service");
    const envFile = join(dir, "apps", "api", "env", "staging.env");
    const unit = readFileSync(unitPath, "utf8");
    for (const line of [
      "User=app-api",
      `WorkingDirectory=${spec.workingDir}`,
      `EnvironmentFile=${envFile}`,
      `ExecStart=/opt/bun/versions/1.5.0/bun --smol ${spec.release.artifactPath}`,
      `ReadWritePaths=${spec.dataDir}`,
      `BindPaths=${spec.dataDir}:${join(spec.appRoot, "data")}`,
      "ProtectSystem=strict",
    ]) {
      expect(unit).toContain(line);
    }
    expect(statSync(join(spec.appRoot, "data")).isDirectory()).toBe(true);
    const env = readFileSync(envFile, "utf8");
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    for (const line of [
      "APP_NAME=api",
      "APP_ENV=staging",
      `PORT=${spec.port}`,
      "LOG_LEVEL=debug",
      `DATA_DIR=${spec.dataDir}`,
      `GIT_SHA=${spec.release.gitSha}`,
      "RELEASE_ID=release-1",
    ]) {
      expect(env).toContain(line);
    }
    expect(env).not.toContain("PORT=9999");
    expect(fake.calls.map((call) => call[0])).toEqual([
      "id",
      "useradd",
      "chown",
      "systemctl",
      "systemctl",
      "systemctl",
    ]);
    expect(fake.calls[1]).toContain("app-api");
    expect(fake.calls[2]).toEqual([
      "chown",
      "-R",
      "app-api:app-api",
      spec.dataDir,
    ]);
    expect(fake.calls.at(-1)).toEqual([
      "systemctl",
      "restart",
      "bunstation-app-api-staging.service",
    ]);

    await supervisor.stop(spec.app, "staging");
    expect(fake.calls.at(-1)).toEqual([
      "systemctl",
      "disable",
      "--now",
      "bunstation-app-api-staging.service",
    ]);
    await supervisor.cleanupApp(app);
    expect(existsSync(unitPath)).toBe(false);
    expect(existsSync(envFile)).toBe(false);
    expect(appUserName("a".repeat(40)).length).toBeLessThanOrEqual(32);
  });

  test("reads the unit's journal output for failed starts", () => {
    const dir = makeDir();
    const calls: string[][] = [];
    const { app } = createRunSpec(dir);
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      run: (argv) => {
        calls.push(argv);
        return {
          code: 0,
          stdout: "Can't find meta/_journal.json file\n\n-- No entries --\n",
          stderr: "",
        };
      },
    });
    expect(supervisor.failureLogs(app, "staging", undefined, 30)).toEqual([
      "Can't find meta/_journal.json file",
    ]);
    expect(calls).toEqual([
      [
        "journalctl",
        "-q",
        "-u",
        "bunstation-app-api-staging.service",
        "-n",
        "30",
        "-o",
        "cat",
        "--no-pager",
      ],
    ]);
  });

  test("stops units the current agent process did not start", async () => {
    const dir = makeDir();
    const fake = new FakeSystem();
    const { app } = createRunSpec(dir);
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      run: fake.run,
    });
    await supervisor.stop(app, "production", "green");
    expect(fake.calls).toEqual([
      [
        "systemctl",
        "disable",
        "--now",
        "bunstation-app-api-production-green.service",
      ],
    ]);
  });

  test("passes PUBLIC_DIR and writes production slot units and env files", async () => {
    const dir = makeDir();
    const fake = new FakeSystem();
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      run: fake.run,
    });
    const { spec, app } = createRunSpec(dir, { outputDirectory: "dist" });
    const publicDir = join(dir, "releases", "release-1", "public");
    await supervisor.start(
      { ...spec, publicDir },
      { log: () => {}, signal: new AbortController().signal },
    );
    expect(
      readFileSync(join(dir, "apps", "api", "env", "staging.env"), "utf8"),
    ).toContain(`PUBLIC_DIR=${publicDir}`);

    const production = app.environments.find(
      (environment) => environment.name === "production",
    )!;
    await supervisor.start(
      {
        ...spec,
        publicDir,
        environment: production,
        port: production.port + 20000,
        slot: "green",
      },
      { log: () => {}, signal: new AbortController().signal },
    );
    const greenUnit = join(
      dir,
      "systemd",
      "bunstation-app-api-production-green.service",
    );
    const greenEnv = join(dir, "apps", "api", "env", "production-green.env");
    expect(readFileSync(greenUnit, "utf8")).toContain(
      `EnvironmentFile=${greenEnv}`,
    );
    expect(readFileSync(greenEnv, "utf8")).toContain(
      `PORT=${production.port + 20000}`,
    );
    await supervisor.cleanupApp(app);
    expect(
      fake.calls.some((call) => call[3]?.includes("production-blue")),
    ).toBe(true);
  });

  test("passes the release bunfig and runs legacy aot releases", async () => {
    const dir = makeDir();
    const fake = new FakeSystem();
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      run: fake.run,
    });
    const { spec } = createRunSpec(dir);
    const bunfigPath = join(dir, "releases", "release-1", "app", "bunfig.toml");
    await supervisor.start(
      { ...spec, bunfigPath },
      { log: () => {}, signal: new AbortController().signal },
    );
    expect(
      readFileSync(
        join(dir, "systemd", "bunstation-app-api-staging.service"),
        "utf8",
      ),
    ).toContain(
      `ExecStart=/opt/bun/versions/1.5.0/bun --smol --config=${bunfigPath} ${spec.release.artifactPath}`,
    );

    const aotPath = join(dir, "releases", "release-1", "app.aot");
    await supervisor.start(
      {
        ...spec,
        release: {
          ...spec.release,
          artifactPath: aotPath,
          artifactKind: "aot",
        },
        bunfigPath: null,
      },
      { log: () => {}, signal: new AbortController().signal },
    );
    expect(
      readFileSync(
        join(dir, "systemd", "bunstation-app-api-staging.service"),
        "utf8",
      ),
    ).toContain(
      `ExecStart=/opt/bun/versions/1.5.0/bun --aot-program-file ${aotPath}`,
    );

    await supervisor.start(
      {
        ...spec,
        release: {
          ...spec.release,
          artifactPath: join(
            dir,
            "releases",
            "release-1",
            "app",
            "package.json",
          ),
          artifactKind: "source",
          startScript: true,
        },
        bunfigPath: null,
      },
      { log: () => {}, signal: new AbortController().signal },
    );
    expect(
      readFileSync(
        join(dir, "systemd", "bunstation-app-api-staging.service"),
        "utf8",
      ),
    ).toContain("ExecStart=/opt/bun/versions/1.5.0/bun --smol --bun run start");
  });

  test("measures an app's memory from its unit cgroups", () => {
    const dir = makeDir();
    const cgroupRoot = join(dir, "cgroup");
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      cgroupRoot,
      run: new FakeSystem().run,
    });
    expect(supervisor.measureMemory({ id: "a", name: "api" })).toBe(0);

    writeMemory(join(cgroupRoot, "bunstation-app-api-staging.service"), 5_000);
    writeMemory(
      join(cgroupRoot, "bunstation-app-api-production-blue.service"),
      7_000,
    );
    writeMemory(
      join(cgroupRoot, "bunstation-app-api-production-green.service"),
      3_000,
    );
    writeMemory(
      join(cgroupRoot, "bunstation-app-other-production-green.service"),
      9_000,
    );
    expect(supervisor.measureMemory({ id: "a", name: "api" })).toBe(15_000);
  });

  test("follows unit logs through journalctl and builds the follow command", () => {
    const dir = makeDir();
    const fake = new FakeSystem();
    const followed: string[] = [];
    const stopped: string[] = [];
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      run: fake.run,
      followJournal: (unitName, onLine) => {
        followed.push(unitName);
        onLine(`line from ${unitName}`);
        return () => {
          stopped.push(unitName);
        };
      },
    });
    const seen: string[] = [];
    const stopStaging = supervisor.followLogs(
      { appId: "app-1", appName: "api", environment: "staging" },
      (line) => seen.push(line),
    );
    expect(followed).toEqual(["bunstation-app-api-staging.service"]);
    expect(seen).toEqual(["line from bunstation-app-api-staging.service"]);
    stopStaging();
    expect(stopped).toEqual(["bunstation-app-api-staging.service"]);

    const stopGreen = supervisor.followLogs(
      {
        appId: "app-1",
        appName: "api",
        environment: "production",
        slot: "green",
      },
      () => {},
    );
    expect(followed.at(-1)).toBe("bunstation-app-api-production-green.service");
    stopGreen();

    expect(journalCommand("bunstation-app-api-staging.service")).toEqual([
      "journalctl",
      "-q",
      "-u",
      "bunstation-app-api-staging.service",
      "-n",
      "200",
      "-f",
      "-o",
      "cat",
      "--no-pager",
    ]);
  });

  test("fails clearly when systemctl restart fails", async () => {
    const dir = makeDir();
    const fake = new FakeSystem();
    fake.failRestart = true;
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      run: fake.run,
    });
    const { spec } = createRunSpec(dir);
    await expect(
      supervisor.start(spec, {
        log: () => {},
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(
      "systemctl restart bunstation-app-api-staging.service failed: restart failed",
    );
  });
});

describe("SystemdCloudflared", () => {
  test("writes a tunnel unit and token file, restarts only on change and cleans up", async () => {
    const dir = makeDir("bunstation-systemd-cf-");
    const fake = new FakeSystem();
    const runner = new SystemdCloudflared({
      path: "/usr/local/bin/cloudflared",
      unitDir: join(dir, "systemd"),
      envFile: join(dir, "etc", "bunstation", "cloudflared.env"),
      run: fake.run,
      log: () => {},
    });
    runner.start("token-one");
    const unitPath = join(dir, "systemd", "bunstation-cloudflared.service");
    const envFile = join(dir, "etc", "bunstation", "cloudflared.env");
    expect(runner.running).toBe(true);
    expect(runner.error).toBeNull();
    expect(readFileSync(envFile, "utf8")).toBe("TUNNEL_TOKEN=token-one\n");
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(unitPath, "utf8")).toContain(
      "ExecStart=/usr/local/bin/cloudflared tunnel --no-autoupdate run --token ${TUNNEL_TOKEN}",
    );
    expect(fake.calls.filter((call) => call[0] === "systemctl")).toEqual([
      ["systemctl", "daemon-reload"],
      ["systemctl", "enable", "bunstation-cloudflared.service"],
      ["systemctl", "restart", "bunstation-cloudflared.service"],
      ["systemctl", "is-active", "--quiet", "bunstation-cloudflared.service"],
    ]);
    const afterStart = fake.calls.length;
    runner.start("token-one");
    expect(fake.calls.slice(afterStart)).toEqual([
      ["systemctl", "is-active", "--quiet", "bunstation-cloudflared.service"],
    ]);
    runner.start("token-two");
    expect(readFileSync(envFile, "utf8")).toBe("TUNNEL_TOKEN=token-two\n");
    expect(fake.calls.at(-1)).toEqual([
      "systemctl",
      "restart",
      "bunstation-cloudflared.service",
    ]);

    await runner.shutdown();
    expect(existsSync(unitPath)).toBe(true);
    await runner.stop();
    expect(existsSync(unitPath)).toBe(false);
    expect(existsSync(envFile)).toBe(false);
    expect(runner.running).toBe(false);
  });

  test("stores a failed start as the runner error", () => {
    const dir = makeDir("bunstation-systemd-cf-");
    const fake = new FakeSystem();
    fake.failRestart = true;
    const runner = new SystemdCloudflared({
      unitDir: join(dir, "systemd"),
      envFile: join(dir, "etc", "bunstation", "cloudflared.env"),
      run: fake.run,
      log: () => {},
    });
    runner.start("token-one");
    expect(runner.running).toBe(false);
    expect(runner.error).toContain(
      "systemctl restart bunstation-cloudflared.service failed: restart failed",
    );
  });
});
