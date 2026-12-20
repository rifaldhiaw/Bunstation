import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { DeployQueue } from "../src/services/deploy-queue.ts";
import { ReleaseService } from "../src/services/releases.ts";
import type { SystemCommand } from "../src/lib/command-runner.ts";
import {
  rebuildAppsOnRuntime,
  RuntimesService,
} from "../src/services/runtimes.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ASSET = "bun-linux-x64.zip";

async function makeZipBytes(version: string): Promise<Uint8Array> {
  const zip = new Bun.Archive({
    "bun-linux-x64/bun": `#!/bin/sh\necho ${version}\n`,
  });
  return new Uint8Array(await zip.bytes());
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

class FakeBunDownloads {
  readonly requested: string[] = [];
  private readonly zips = new Map<string, Uint8Array>();
  private readonly sums = new Map<string, string>();

  publish(version: string, bytes?: Uint8Array): void {
    const zip = bytes ?? new Uint8Array();
    this.zips.set(
      `https://github.com/oven-sh/bun/releases/download/bun-v${version}/${ASSET}`,
      zip,
    );
    this.sums.set(
      `https://github.com/oven-sh/bun/releases/download/bun-v${version}/SHASUMS256.txt`,
      `${sha256(zip)}  ${ASSET}\n`,
    );
  }

  fetch = async (input: string | URL): Promise<Response> => {
    const url = String(input);
    this.requested.push(url);
    if (this.zips.has(url)) {
      const bytes = this.zips.get(url)!;
      const body = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      return new Response(body, { status: 200 });
    }
    if (this.sums.has(url)) {
      return new Response(this.sums.get(url)!, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
}

interface Harness {
  dir: string;
  versionsDir: string;
  unitDir: string;
  db: ReturnType<typeof openDatabase>;
  apps: AppService;
  releases: ReleaseService;
  queue: DeployQueue;
  downloads: FakeBunDownloads;
  reported: Map<string, string>;
  service: RuntimesService;
}

function createHarness(
  options: { platform?: string; arch?: string } = {},
): Harness {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-runtimes-"));
  dirs.push(dir);
  const versionsDir = join(dir, "versions");
  const unitDir = join(dir, "systemd");
  mkdirSync(unitDir, { recursive: true });
  const db = openDatabase(":memory:");
  const apps = new AppService(db, { portStart: 22000, portEnd: 22099 });
  const releases = new ReleaseService(db);
  const queue = new DeployQueue(db, {
    run: async () => ({ releaseId: null }),
  });
  const downloads = new FakeBunDownloads();
  const reported = new Map<string, string>();
  const run: SystemCommand = (argv) => {
    const version = reported.get(argv[0] ?? "");
    if (version === undefined) {
      return { code: 1, stdout: "", stderr: "not executable" };
    }
    return { code: 0, stdout: `${version}\n`, stderr: "" };
  };
  const service = new RuntimesService(db, apps, releases, {
    versionsDir,
    baseBunPath: "/usr/local/bin/bun",
    baseBunVersion: "1.5.0",
    platform: options.platform ?? "linux",
    arch: options.arch ?? "x64",
    unitDir,
    fetch: downloads.fetch,
    run,
    log: () => {},
  });
  return {
    dir,
    versionsDir,
    unitDir,
    db,
    apps,
    releases,
    queue,
    downloads,
    reported,
    service,
  };
}

describe("RuntimesService", () => {
  test("lists the base runtime and installs a checksummed version as default", async () => {
    const harness = createHarness();
    const initial = harness.service.list();
    expect(initial).toEqual([
      {
        version: "1.5.0",
        path: "/usr/local/bin/bun",
        base: true,
        default: true,
        releaseCount: 0,
        inUse: true,
      },
    ]);

    const zip = await makeZipBytes("1.6.0");
    harness.downloads.publish("1.6.0", zip);
    let tempRoot = "";
    const service = new RuntimesService(
      harness.db,
      harness.apps,
      harness.releases,
      {
        versionsDir: harness.versionsDir,
        baseBunPath: "/usr/local/bin/bun",
        baseBunVersion: "1.5.0",
        platform: "linux",
        arch: "x64",
        unitDir: harness.unitDir,
        fetch: harness.downloads.fetch,
        run: (argv) => {
          const code = argv[1] === "--version";
          if (!code) return { code: 1, stdout: "", stderr: "" };
          tempRoot = argv[0] ?? "";
          return { code: 0, stdout: "1.6.0\n", stderr: "" };
        },
        log: () => {},
      },
    );
    const installed = await service.install({ version: "1.6.0" });
    expect(tempRoot).toContain("bun-linux-x64/bun");
    expect(installed).toMatchObject({
      version: "1.6.0",
      path: join(harness.versionsDir, "1.6.0", "bun"),
      base: false,
      default: true,
      releaseCount: 0,
      inUse: true,
    });
    expect(existsSync(installed.path)).toBe(true);
    expect(statSync(installed.path).mode & 0o111).toBeGreaterThan(0);
    expect(service.defaultRuntime()).toEqual({
      version: "1.6.0",
      bunPath: installed.path,
    });
    expect(service.list().map((item) => item.version)).toEqual([
      "1.6.0",
      "1.5.0",
    ]);
    expect(harness.downloads.requested.some((url) => url.endsWith(ASSET))).toBe(
      true,
    );
    expect(
      harness.downloads.requested.some((url) => url.endsWith("SHASUMS256.txt")),
    ).toBe(true);
  });

  test("rejects bad checksums, bad versions and missing assets", async () => {
    const harness = createHarness();
    await expect(
      harness.service.install({ version: "../evil" }),
    ).rejects.toMatchObject({ code: "INVALID_BUN_VERSION", status: 400 });
    await expect(
      harness.service.install({ version: "1.9.0" }),
    ).rejects.toMatchObject({
      code: "RUNTIME_DOWNLOAD_FAILED",
      status: 502,
    });

    const zip = await makeZipBytes("1.6.0");
    harness.downloads.publish("1.6.0", zip);
    const badSums = new RuntimesService(
      harness.db,
      harness.apps,
      harness.releases,
      {
        versionsDir: harness.versionsDir,
        baseBunPath: "/usr/local/bin/bun",
        baseBunVersion: "1.5.0",
        platform: "linux",
        arch: "x64",
        unitDir: harness.unitDir,
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith("SHASUMS256.txt")) {
            return new Response(`${"0".repeat(64)}  ${ASSET}\n`);
          }
          return harness.downloads.fetch(input);
        },
        run: () => ({ code: 0, stdout: "1.6.0\n", stderr: "" }),
      },
    );
    await expect(badSums.install({ version: "1.6.0" })).rejects.toMatchObject({
      code: "RUNTIME_DOWNLOAD_FAILED",
      status: 502,
    });
    expect(existsSync(join(harness.versionsDir, "1.6.0", "bun"))).toBe(false);

    const wrongVersion = new RuntimesService(
      harness.db,
      harness.apps,
      harness.releases,
      {
        versionsDir: harness.versionsDir,
        baseBunPath: "/usr/local/bin/bun",
        baseBunVersion: "1.5.0",
        platform: "linux",
        arch: "x64",
        unitDir: harness.unitDir,
        fetch: harness.downloads.fetch,
        run: () => ({ code: 0, stdout: "1.6.1\n", stderr: "" }),
      },
    );
    await expect(
      wrongVersion.install({ version: "1.6.0" }),
    ).rejects.toMatchObject({ code: "RUNTIME_INSTALL_FAILED", status: 502 });

    const mac = createHarness({ platform: "darwin", arch: "arm64" });
    expect(mac.service.list()[0]?.version).toBe("1.5.0");
    const windows = createHarness({ platform: "win32", arch: "x64" });
    await expect(
      windows.service.install({ version: "1.6.0" }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_PLATFORM", status: 400 });
  });

  test("only removes a runtime nothing uses", async () => {
    const harness = createHarness();
    const installVersion = async (version: string): Promise<void> => {
      const zip = await makeZipBytes(version);
      harness.downloads.publish(version, zip);
      const service = new RuntimesService(
        harness.db,
        harness.apps,
        harness.releases,
        {
          versionsDir: harness.versionsDir,
          baseBunPath: "/usr/local/bin/bun",
          baseBunVersion: "1.5.0",
          platform: "linux",
          arch: "x64",
          unitDir: harness.unitDir,
          fetch: harness.downloads.fetch,
          run: () => ({ code: 0, stdout: `${version}\n`, stderr: "" }),
          log: () => {},
        },
      );
      await service.install({ version });
    };
    await installVersion("1.6.0");
    await installVersion("1.7.0");

    const app = harness.apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    harness.releases.create({
      appId: app.id,
      gitSha: "a".repeat(40),
      gitRef: "refs/heads/main",
      bunVersion: "1.6.0",
      artifactPath: "/tmp/app.aot",
      artifactBytes: 1,
    });

    expect(() => harness.service.remove("1.7.0")).toThrow("build runtime");
    expect(() => harness.service.remove("1.5.0")).toThrow(
      "agent's own runtime",
    );
    expect(() => harness.service.remove("1.6.0")).toThrow(
      "still used by 1 release",
    );
    expect(() => harness.service.remove("9.9.9")).toThrow("not installed");

    const unitPath = join(
      harness.unitDir,
      "bunstation-app-api-production-green.service",
    );
    writeFileSync(
      unitPath,
      `[Service]\nExecStart=${join(harness.versionsDir, "1.6.0", "bun")} --aot-program-file /x\n`,
    );
    harness.db.query("DELETE FROM releases").run();
    expect(() => harness.service.remove("1.6.0")).toThrow("systemd unit");
    rmSync(unitPath);
    harness.service.remove("1.6.0");
    expect(existsSync(join(harness.versionsDir, "1.6.0"))).toBe(false);

    // Now 1.7.0 is the default build runtime and was never used.
    const zip = await makeZipBytes("1.8.0");
    harness.downloads.publish("1.8.0", zip);
    const latest = new RuntimesService(
      harness.db,
      harness.apps,
      harness.releases,
      {
        versionsDir: harness.versionsDir,
        baseBunPath: "/usr/local/bin/bun",
        baseBunVersion: "1.5.0",
        platform: "linux",
        arch: "x64",
        unitDir: harness.unitDir,
        fetch: harness.downloads.fetch,
        run: () => ({ code: 0, stdout: "1.8.0\n", stderr: "" }),
        log: () => {},
      },
    );
    await latest.install({ version: "1.8.0" });
    latest.remove("1.7.0");
    expect(existsSync(join(harness.versionsDir, "1.7.0"))).toBe(false);
  });

  test("enqueues rebuilds only for apps behind the default runtime", async () => {
    const harness = createHarness();
    const zip = await makeZipBytes("1.6.0");
    harness.downloads.publish("1.6.0", zip);
    const service = new RuntimesService(
      harness.db,
      harness.apps,
      harness.releases,
      {
        versionsDir: harness.versionsDir,
        baseBunPath: "/usr/local/bin/bun",
        baseBunVersion: "1.5.0",
        platform: "linux",
        arch: "x64",
        unitDir: harness.unitDir,
        fetch: harness.downloads.fetch,
        run: () => ({ code: 0, stdout: "1.6.0\n", stderr: "" }),
        log: () => {},
      },
    );
    await service.install({ version: "1.6.0" });

    const behind = harness.apps.create({
      name: "behind",
      repoUrl: "https://github.com/acme/behind",
    });
    const ahead = harness.apps.create({
      name: "ahead",
      repoUrl: "https://github.com/acme/ahead",
    });
    const idle = harness.apps.create({
      name: "idle",
      repoUrl: "https://github.com/acme/idle",
    });
    const releaseBehind = harness.releases.create({
      appId: behind.id,
      gitSha: "a".repeat(40),
      gitRef: "refs/heads/main",
      bunVersion: "1.5.0",
      artifactPath: "/tmp/a.aot",
      artifactBytes: 1,
    });
    const releaseAhead = harness.releases.create({
      appId: ahead.id,
      gitSha: "b".repeat(40),
      gitRef: "refs/heads/main",
      bunVersion: "1.6.0",
      artifactPath: "/tmp/b.aot",
      artifactBytes: 1,
    });
    harness.db
      .query(
        "UPDATE environments SET release_id = ? WHERE app_id = ? AND name = 'staging'",
      )
      .run(releaseBehind.id, behind.id);
    harness.db
      .query(
        "UPDATE environments SET release_id = ? WHERE app_id = ? AND name = 'staging'",
      )
      .run(releaseAhead.id, ahead.id);
    void idle;

    const deployments = rebuildAppsOnRuntime(
      service,
      harness.apps,
      harness.releases,
      harness.queue,
      "1.6.0",
    );
    expect(deployments).toHaveLength(1);
    expect(deployments[0]).toMatchObject({
      appId: behind.id,
      environment: "staging",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
      trigger: "rebuild",
      status: "queued",
    });
    expect(() =>
      rebuildAppsOnRuntime(
        service,
        harness.apps,
        harness.releases,
        harness.queue,
        "1.5.0",
      ),
    ).toThrow("not the build runtime");
    expect(() =>
      rebuildAppsOnRuntime(
        service,
        harness.apps,
        harness.releases,
        harness.queue,
        "9.9.9",
      ),
    ).toThrow("not installed");
  });
});
