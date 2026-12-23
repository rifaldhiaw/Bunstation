import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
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
import {
  buildUpgradeScript,
  UpdatesService,
  type UpdateFetch,
} from "../src/services/updates.ts";
import { AGENT_VERSION } from "../src/lib/version.ts";
import { expectHttpError } from "./helpers.ts";

interface Call {
  url: string;
  headers: Headers;
}

function fakeFetch(response: () => Response | Promise<Response>): {
  calls: Call[];
  fetch: UpdateFetch;
} {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (input, init) => {
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers),
      });
      return response();
    },
  };
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-update-"));
  dirs.push(dir);
  return dir;
}

describe("UpdatesService", () => {
  test("checks GitHub for a newer release and caches the answer", async () => {
    const github = fakeFetch(() =>
      Response.json({
        tag_name: "v9.9.9",
        html_url: "https://github.com/acme/station/releases/tag/v9.9.9",
      }),
    );
    let clock = 1000;
    const service = new UpdatesService({
      supported: true,
      repo: "acme/station",
      token: () => "ghp-secret",
      fetch: github.fetch,
      now: () => clock,
    });
    expect(service.supportsUpgrade()).toBe(true);

    const status = await service.status();
    expect(status).toEqual({
      current: AGENT_VERSION,
      latest: "9.9.9",
      updateAvailable: true,
      releaseUrl: "https://github.com/acme/station/releases/tag/v9.9.9",
      error: null,
      upgrading: false,
      upgradeRelease: null,
    });
    expect(github.calls.length).toBe(1);
    expect(github.calls[0]!.url).toBe(
      "https://api.github.com/repos/acme/station/releases/latest",
    );
    expect(github.calls[0]!.headers.get("authorization")).toBe(
      "Bearer ghp-secret",
    );
    expect(github.calls[0]!.headers.get("accept")).toBe(
      "application/vnd.github+json",
    );

    clock += 1000;
    expect((await service.status()).latest).toBe("9.9.9");
    expect(github.calls.length).toBe(1);

    await service.status(true);
    expect(github.calls.length).toBe(2);
  });

  test("reports GitHub failures and bad tags as status errors", async () => {
    const failing = new UpdatesService({
      repo: "acme/station",
      fetch: async () => new Response("boom", { status: 503 }),
    });
    const failed = await failing.status();
    expect(failed).toMatchObject({
      current: AGENT_VERSION,
      latest: null,
      updateAvailable: false,
      error: "GitHub returned 503 for acme/station's latest release.",
    });

    const badTag = new UpdatesService({
      repo: "acme/station",
      fetch: async () => Response.json({ tag_name: "nightly" }),
    });
    expect((await badTag.status()).error).toContain("nightly");

    const throwing = new UpdatesService({
      repo: "acme/station",
      fetch: async () => {
        throw new Error("offline");
      },
    });
    expect((await throwing.status()).error).toContain("offline");

    const noAuth = fakeFetch(() => Response.json({ tag_name: "v0.0.1" }));
    const anonymous = new UpdatesService({
      repo: "acme/station",
      fetch: noAuth.fetch,
    });
    const status = await anonymous.status();
    expect(status.updateAvailable).toBe(false);
    expect(noAuth.calls[0]!.headers.get("authorization")).toBeNull();
  });

  test("starts a detached upgrade through systemd-run", async () => {
    const dataDir = tempDir();
    const spawned: string[][] = [];
    let clock = 10_000;
    const service = new UpdatesService({
      supported: true,
      repo: "acme/station",
      dataDir,
      now: () => clock,
      spawn: (args) => spawned.push(args),
    });

    const started = service.start({ release: "0.2.4" });
    expect(started).toEqual({ from: AGENT_VERSION, release: "v0.2.4" });
    expect(spawned.length).toBe(1);
    const args = spawned[0]!;
    expect(args.slice(0, 6)).toEqual([
      "systemd-run",
      "--no-block",
      "--collect",
      "--unit",
      "bunstation-upgrade",
      "/bin/bash",
    ]);
    const scriptPath = args[6]!;
    expect(scriptPath).toBe(join(dataDir, "upgrade.sh"));
    expect(statSync(scriptPath).mode & 0o777).toBe(0o600);
    const script = readFileSync(scriptPath, "utf8");
    expect(script).toContain("REPO='acme/station'");
    expect(script).toContain("RELEASE='v0.2.4'");
    expect(script).toContain(
      "ASSET_BASE='https://github.com/acme/station/releases/download/v0.2.4'",
    );
    expect(script).toContain('EXPECTED="${RELEASE#v}"');
    expect(script).toContain("sha256sum -c -");
    expect(script).toContain('PREV="${AOT}.prev"');
    expect(script).toContain("systemctl restart bunstation.service");
    expect(script).toContain("rolling back to $CURRENT");
    expect(script).toContain("CONFIG_FILE='/etc/bunstation/agent.env'");

    expectHttpError(() => service.start({}), 409, "UPGRADE_IN_PROGRESS");
    expectHttpError(
      () => service.start({ release: "nightly" }),
      400,
      "INVALID_INPUT",
    );
    const inProgress = await service.status();
    expect(inProgress.upgrading).toBe(true);
    expect(inProgress.upgradeRelease).toBe("v0.2.4");

    clock += 6 * 60 * 1000;
    const idle = await service.status();
    expect(idle.upgrading).toBe(false);
    expect(idle.upgradeRelease).toBeNull();
    const latest = service.start({});
    expect(latest).toEqual({ from: AGENT_VERSION, release: null });
    const latestScript = readFileSync(scriptPath, "utf8");
    expect(latestScript).toContain("RELEASE=''");
    expect(latestScript).toContain("releases/latest/download");
  });

  test("rejects upgrades when unsupported or when spawning fails", () => {
    const unsupported = new UpdatesService({});
    expect(unsupported.supportsUpgrade()).toBe(false);
    expectHttpError(() => unsupported.start({}), 400, "UPGRADE_UNSUPPORTED");

    const failing = new UpdatesService({
      supported: true,
      dataDir: tempDir(),
      spawn: () => {
        throw new Error("systemd-run missing");
      },
    });
    expectHttpError(() => failing.start({}), 500, "UPGRADE_FAILED");
  });

  test("builds a script that quotes the install paths", () => {
    const script = buildUpgradeScript({
      repo: "acme/station",
      release: "",
      current: "0.2.3",
      aotPath: "/opt/bun's station/bunstation.aot",
      configPath: "/etc/bunstation/agent.env",
    });
    expect(script).toContain("AOT='/opt/bun'\\''s station/bunstation.aot'");
    expect(script).toContain("CURRENT='0.2.3'");
  });
});

interface ScriptHarness {
  root: string;
  stateDir: string;
  aotPath: string;
  run(): { exitCode: number | null; output: string; restarts: number };
}

const FAKE_CURL = `#!/bin/bash
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -H) shift 2 ;;
    --max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
state="$FAKE_STATE_DIR"
case "$url" in
  *"/api/v1/health")
    [ -f "$state/healthy" ] || exit 22
    cat "$state/version.json"
    ;;
  *"/SHA256SUMS")
    [ -n "$out" ] || exit 22
    cat "$state/sha256sums" > "$out"
    ;;
  *".aot")
    [ -n "$out" ] || exit 22
    cp "$state/new.aot" "$out"
    ;;
  *) exit 22 ;;
esac
`;

const FAKE_SYSTEMCTL = `#!/bin/bash
state="$FAKE_STATE_DIR"
cmd="$1"
shift
case "$cmd" in
  cat) exit 0 ;;
  is-active) [ -f "$state/healthy" ] && exit 0 || exit 3 ;;
  restart)
    count=0
    [ -f "$state/restarts" ] && count=$(cat "$state/restarts")
    count=$((count + 1))
    echo "$count" > "$state/restarts"
    if [ -f "$state/restart-$count-version" ]; then
      v="$(cat "$state/restart-$count-version")"
      printf '{"ok":true,"name":"bunstation","version":"%s"}\n' "$v" > "$state/version.json"
    fi
    if [ -f "$state/restart-$count-unhealthy" ]; then
      rm -f "$state/healthy"
    fi
    if [ -f "$state/restart-$count-healthy" ]; then
      touch "$state/healthy"
    fi
    if [ -f "$state/restart-$count-fail" ]; then
      exit 1
    fi
    exit 0
    ;;
  *) exit 0 ;;
esac
`;

function createScriptHarness(): ScriptHarness {
  const root = tempDir();
  const binDir = join(root, "bin");
  const stateDir = join(root, "state");
  const installDir = join(root, "opt", "bunstation");
  const configDir = join(root, "etc", "bunstation");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(installDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const writeBin = (name: string, content: string): void => {
    const path = join(binDir, name);
    writeFileSync(path, content);
    chmodSync(path, 0o755);
  };
  writeBin("curl", FAKE_CURL);
  writeBin("systemctl", FAKE_SYSTEMCTL);
  writeBin("id", "#!/bin/bash\necho 0\n");
  writeBin("uname", "#!/bin/bash\necho x86_64\n");
  writeBin("sleep", "#!/bin/bash\nexit 0\n");
  writeBin("journalctl", "#!/bin/bash\nexit 0\n");
  writeBin("sha256sum", "#!/bin/bash\ncat >/dev/null\nexit 0\n");

  const aotPath = join(installDir, "bunstation.aot");
  const configPath = join(configDir, "agent.env");
  writeFileSync(aotPath, "old-aot");
  writeFileSync(configPath, "BUNSTATION_PORT=7777\n");
  writeFileSync(join(stateDir, "new.aot"), "new-aot");
  writeFileSync(join(stateDir, "version.json"), VERSION_JSON("0.2.3"));
  writeFileSync(join(stateDir, "healthy"), "");
  writeFileSync(
    join(stateDir, "sha256sums"),
    "deadbeef  bunstation-linux-x64.aot\n",
  );

  const scriptPath = join(root, "upgrade.sh");
  writeFileSync(
    scriptPath,
    buildUpgradeScript({
      repo: "acme/station",
      release: "v0.2.4",
      current: "0.2.3",
      aotPath,
      configPath,
    }),
  );
  chmodSync(scriptPath, 0o755);

  return {
    root,
    stateDir,
    aotPath,
    run() {
      const result = Bun.spawnSync(["/bin/bash", scriptPath], {
        env: {
          ...process.env,
          PATH: `${binDir}:/usr/bin:/bin:/sbin:/usr/sbin`,
          FAKE_STATE_DIR: stateDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const restartsPath = join(stateDir, "restarts");
      return {
        exitCode: result.exitCode,
        output: result.stdout.toString() + result.stderr.toString(),
        restarts: existsSync(restartsPath)
          ? Number(readFileSync(restartsPath, "utf8").trim())
          : 0,
      };
    },
  };
}

function VERSION_JSON(version: string): string {
  return JSON.stringify({ ok: true, name: "bunstation", version }) + "\n";
}

describe("upgrade script", () => {
  test("swaps the agent, verifies the checksum and restarts", () => {
    const harness = createScriptHarness();
    writeFileSync(join(harness.stateDir, "restart-1-version"), "0.2.4\n");
    const result = harness.run();
    expect(result.exitCode).toBe(0);
    expect(result.restarts).toBe(1);
    expect(result.output).toContain("checksum verified");
    expect(result.output).toContain("upgraded Bunstation 0.2.3 -> 0.2.4");
    expect(readFileSync(harness.aotPath, "utf8")).toBe("new-aot");
  });

  test("rolls back atomically when the new version does not match", () => {
    const harness = createScriptHarness();
    writeFileSync(join(harness.stateDir, "restart-1-version"), "9.9.9\n");
    writeFileSync(join(harness.stateDir, "restart-2-version"), "0.2.3\n");
    const result = harness.run();
    expect(result.exitCode).toBe(1);
    expect(result.restarts).toBe(2);
    expect(result.output).toContain("rolling back to 0.2.3");
    expect(result.output).toContain("rolled back to Bunstation 0.2.3");
    expect(readFileSync(harness.aotPath, "utf8")).toBe("old-aot");
    expect(existsSync(`${harness.aotPath}.rollback`)).toBe(false);
  });

  test("rolls back when the new agent stays unhealthy", () => {
    const harness = createScriptHarness();
    writeFileSync(join(harness.stateDir, "restart-1-unhealthy"), "");
    writeFileSync(join(harness.stateDir, "restart-2-healthy"), "");
    const result = harness.run();
    expect(result.exitCode).toBe(1);
    expect(result.restarts).toBe(2);
    expect(result.output).toContain("did not come back healthy");
    expect(result.output).toContain("rolled back to Bunstation 0.2.3");
    expect(readFileSync(harness.aotPath, "utf8")).toBe("old-aot");
  });

  test("keeps going to rollback when the restart command fails", () => {
    const harness = createScriptHarness();
    writeFileSync(join(harness.stateDir, "restart-1-version"), "0.2.4\n");
    writeFileSync(join(harness.stateDir, "restart-1-unhealthy"), "");
    writeFileSync(join(harness.stateDir, "restart-1-fail"), "");
    writeFileSync(join(harness.stateDir, "restart-2-version"), "0.2.3\n");
    writeFileSync(join(harness.stateDir, "restart-2-healthy"), "");
    const result = harness.run();
    expect(result.exitCode).toBe(1);
    expect(result.restarts).toBe(2);
    expect(result.output).toContain(
      "restart command failed; waiting for health",
    );
    expect(result.output).toContain("rolled back to Bunstation 0.2.3");
    expect(readFileSync(harness.aotPath, "utf8")).toBe("old-aot");
  });

  test("fails before replacing when SHA256SUMS is missing", () => {
    const harness = createScriptHarness();
    rmSync(join(harness.stateDir, "sha256sums"));
    const result = harness.run();
    expect(result.exitCode).toBe(1);
    expect(result.restarts).toBe(0);
    expect(result.output).toContain("Could not download");
    expect(readFileSync(harness.aotPath, "utf8")).toBe("old-aot");
  });
});
