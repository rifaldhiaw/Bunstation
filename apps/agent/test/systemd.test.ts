import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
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
      const action = argv[1];
      if (action === "is-active") {
        return { code: this.active ? 0 : 3, stdout: "", stderr: "" };
      }
      if (action === "restart") {
        if (this.failRestart) {
          return { code: 1, stdout: "", stderr: "restart failed" };
        }
        this.active = true;
      }
      if (action === "disable") this.active = false;
      return { code: 0, stdout: "", stderr: "" };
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

function createRunSpec(
  dir: string,
  extra: Record<string, unknown> = {},
): {
  spec: RunSpec;
  app: AppWithEnvironments;
} {
  const db = openDatabase(":memory:");
  const apps = new AppService(db, { portStart: 25000, portEnd: 25099 });
  const app = apps.create({
    name: "api",
    repoUrl: "https://github.com/acme/api",
    ...extra,
  });
  const environment = app.environments.find((env) => env.name === "staging")!;
  db.close();
  const spec: RunSpec = {
    app,
    environment,
    release: {
      id: "release-1",
      appId: app.id,
      gitSha: "a".repeat(40),
      gitRef: "refs/heads/main",
      bunVersion: "1.5.0",
      artifactPath: join(dir, "releases", "release-1", "app.aot"),
      artifactBytes: 1234,
      createdAt: "2026-12-19T00:00:00.000Z",
    },
    port: environment.port,
    dataDir: join(dir, "apps", "api", "data"),
    envDir: join(dir, "apps", "api", "env"),
    bunPath: "/opt/bun/versions/1.5.0/bun",
    extraEnv: { LOG_LEVEL: "debug", PORT: "9999" },
  };
  return { spec, app };
}

describe("SystemdSupervisor", () => {
  test("writes a sandboxed unit and env file, creates the app user and manages the unit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-systemd-"));
    dirs.push(dir);
    const fake = new FakeSystem();
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      run: fake.run,
    });
    const { spec, app } = createRunSpec(dir);
    const logs: string[] = [];

    await supervisor.start(spec, {
      log: (line) => logs.push(line),
      signal: new AbortController().signal,
    });

    const unitPath = join(dir, "systemd", "bunstation-app-api-staging.service");
    const envFile = join(dir, "apps", "api", "env", "staging.env");
    expect(existsSync(unitPath)).toBe(true);
    const unit = readFileSync(unitPath, "utf8");
    expect(unit).toContain("User=app-api");
    expect(unit).toContain("Group=app-api");
    expect(unit).toContain(`WorkingDirectory=${spec.dataDir}`);
    expect(unit).toContain(`EnvironmentFile=${envFile}`);
    expect(unit).toContain(
      `ExecStart=/opt/bun/versions/1.5.0/bun --aot-program-file ${spec.release.artifactPath}`,
    );
    expect(unit).toContain(`ReadWritePaths=${spec.dataDir}`);
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("ProtectSystem=strict");

    const env = readFileSync(envFile, "utf8");
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(env).toContain("APP_NAME=api");
    expect(env).toContain("APP_ENV=staging");
    expect(env).toContain(`PORT=${spec.port}`);
    expect(env).not.toContain("PORT=9999");
    expect(env).toContain("LOG_LEVEL=debug");
    expect(env).toContain("HOST=127.0.0.1");
    expect(env).toContain(`DATA_DIR=${spec.dataDir}`);
    expect(env).toContain(`HOME=${spec.dataDir}`);
    expect(env).toContain("NODE_ENV=production");
    expect(env).toContain(`GIT_SHA=${spec.release.gitSha}`);
    expect(env).toContain("RELEASE_ID=release-1");

    expect(fake.calls.map((call) => call[0])).toEqual([
      "id",
      "useradd",
      "chown",
      "systemctl",
      "systemctl",
      "systemctl",
    ]);
    expect(fake.calls[1]).toEqual([
      "useradd",
      "--system",
      "--user-group",
      "--no-create-home",
      "--home-dir",
      spec.dataDir,
      "--shell",
      "/usr/sbin/nologin",
      "app-api",
    ]);
    expect(fake.calls[2]).toEqual([
      "chown",
      "-R",
      "app-api:app-api",
      spec.dataDir,
    ]);
    expect(fake.calls[3]).toEqual(["systemctl", "daemon-reload"]);
    expect(fake.calls[4]).toEqual([
      "systemctl",
      "enable",
      "bunstation-app-api-staging.service",
    ]);
    expect(fake.calls[5]).toEqual([
      "systemctl",
      "restart",
      "bunstation-app-api-staging.service",
    ]);
    expect(
      logs.some((line) => line.includes("SYSTEMD SUPERVISOR: started")),
    ).toBe(true);

    await supervisor.stop(spec.app, "staging");
    expect(fake.calls.at(-1)).toEqual([
      "systemctl",
      "disable",
      "--now",
      "bunstation-app-api-staging.service",
    ]);

    const before = fake.calls.length;
    await supervisor.stopAll();
    expect(fake.calls.length).toBe(before);

    await supervisor.cleanupApp(app);
    expect(existsSync(unitPath)).toBe(false);
    expect(existsSync(envFile)).toBe(false);
    expect(fake.calls.at(-1)).toEqual(["systemctl", "daemon-reload"]);
    expect(appUserName("a".repeat(40)).length).toBeLessThanOrEqual(32);
  });

  test("stops units the current agent process did not start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-systemd-"));
    dirs.push(dir);
    const fake = new FakeSystem();
    const { app } = createRunSpec(dir);
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      run: fake.run,
    });

    await supervisor.stop(app, "staging");
    expect(fake.calls).toEqual([
      ["systemctl", "disable", "--now", "bunstation-app-api-staging.service"],
    ]);

    await supervisor.stop(app, "production", "green");
    expect(fake.calls.at(-1)).toEqual([
      "systemctl",
      "disable",
      "--now",
      "bunstation-app-api-production-green.service",
    ]);
  });

  test("passes PUBLIC_DIR when the app sets an output directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-systemd-"));
    dirs.push(dir);
    const fake = new FakeSystem();
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      run: fake.run,
    });
    const { spec } = createRunSpec(dir, { outputDirectory: "dist" });

    await supervisor.start(spec, {
      log: () => {},
      signal: new AbortController().signal,
    });

    const envFile = join(dir, "apps", "api", "env", "staging.env");
    const env = readFileSync(envFile, "utf8");
    expect(env).toContain(
      `PUBLIC_DIR=${join(dir, "releases", "release-1", "public")}`,
    );
  });

  test("writes -blue and -green units and env files for production slots", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-systemd-"));
    dirs.push(dir);
    const fake = new FakeSystem();
    const supervisor = new SystemdSupervisor({
      unitDir: join(dir, "systemd"),
      dataDir: dir,
      run: fake.run,
    });
    const { spec, app } = createRunSpec(dir);
    const production = app.environments.find(
      (environment) => environment.name === "production",
    )!;

    await supervisor.start(
      {
        ...spec,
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
    expect(existsSync(greenUnit)).toBe(true);
    expect(existsSync(greenEnv)).toBe(true);
    expect(readFileSync(greenUnit, "utf8")).toContain(
      `EnvironmentFile=${greenEnv}`,
    );
    expect(readFileSync(greenEnv, "utf8")).toContain(
      `PORT=${production.port + 20000}`,
    );
    expect(fake.calls).toContainEqual([
      "systemctl",
      "restart",
      "bunstation-app-api-production-green.service",
    ]);

    await supervisor.stop(app, "production", "green");
    expect(fake.calls.at(-1)).toEqual([
      "systemctl",
      "disable",
      "--now",
      "bunstation-app-api-production-green.service",
    ]);

    await supervisor.cleanupApp(app);
    expect(existsSync(greenUnit)).toBe(false);
    expect(existsSync(greenEnv)).toBe(false);
    expect(
      fake.calls.some(
        (call) =>
          call[0] === "systemctl" &&
          call[3] === "bunstation-app-api-production-blue.service",
      ),
    ).toBe(true);
  });

  test("follows unit logs through journalctl for staging and production slots", () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-systemd-"));
    dirs.push(dir);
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
    expect(stopped.at(-1)).toBe("bunstation-app-api-production-green.service");
  });

  test("builds the journalctl follow command", () => {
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
    const dir = mkdtempSync(join(tmpdir(), "bunstation-systemd-"));
    dirs.push(dir);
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
  test("writes a tunnel unit and token file, restarts only on change, and cleans up on stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-systemd-cf-"));
    dirs.push(dir);
    const fake = new FakeSystem();
    const logs: string[] = [];
    const runner = new SystemdCloudflared({
      path: "/usr/local/bin/cloudflared",
      unitDir: join(dir, "systemd"),
      envFile: join(dir, "etc", "bunstation", "cloudflared.env"),
      run: fake.run,
      log: (line) => logs.push(line),
    });

    runner.start("token-one");
    const unitPath = join(dir, "systemd", "bunstation-cloudflared.service");
    const envFile = join(dir, "etc", "bunstation", "cloudflared.env");
    expect(runner.running).toBe(true);
    expect(runner.error).toBeNull();
    expect(readFileSync(envFile, "utf8")).toBe("TUNNEL_TOKEN=token-one\n");
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    const unit = readFileSync(unitPath, "utf8");
    expect(unit).toContain(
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
    expect(existsSync(envFile)).toBe(true);
    expect(runner.running).toBe(true);

    await runner.stop();
    expect(existsSync(unitPath)).toBe(false);
    expect(existsSync(envFile)).toBe(false);
    expect(runner.running).toBe(false);
    expect(logs).toEqual([]);
  });

  test("stores a failed start as the runner error", () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-systemd-cf-"));
    dirs.push(dir);
    const fake = new FakeSystem();
    fake.failRestart = true;
    const logs: string[] = [];
    const runner = new SystemdCloudflared({
      unitDir: join(dir, "systemd"),
      envFile: join(dir, "etc", "bunstation", "cloudflared.env"),
      run: fake.run,
      log: (line) => logs.push(line),
    });

    runner.start("token-one");
    expect(runner.running).toBe(false);
    expect(runner.error).toContain(
      "systemctl restart bunstation-cloudflared.service failed: restart failed",
    );
    expect(
      logs.some((line) => line.includes("[cloudflared] failed to start")),
    ).toBe(true);
  });
});
