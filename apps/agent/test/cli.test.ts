import { describe, expect, test } from "bun:test";
import {
  apiCommand,
  CliError,
  main,
  parseCliArgs,
  shellQuote,
  tunnelArgs,
  upgradeScript,
  type CliIo,
  type TunnelHandle,
} from "../../../scripts/bunstation-cli.ts";

interface RunRecord {
  argv: string[];
}

function createFakeIo(
  options: {
    tunnelReady?: boolean;
    tunnelExit?: number;
    run?: (argv: string[]) => { code: number; stdout: string; stderr: string };
  } = {},
) {
  const tunnels: string[][] = [];
  const browser: string[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const runs: RunRecord[] = [];
  const sleeps: number[] = [];
  const io: CliIo = {
    startTunnel: (argv): TunnelHandle => {
      tunnels.push(argv);
      return {
        exited: Promise.resolve(options.tunnelExit ?? 0),
        stop: () => {},
      };
    },
    checkTunnel: async () => options.tunnelReady ?? true,
    openBrowser: (url) => {
      browser.push(url);
    },
    run: async (argv) => {
      runs.push({ argv });
      return (
        options.run?.(argv) ?? {
          code: 0,
          stdout: "{}",
          stderr: "",
        }
      );
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (line) => {
      logs.push(line);
    },
    error: (line) => {
      errors.push(line);
    },
  };
  return { io, tunnels, browser, logs, errors, runs, sleeps };
}

const APP = {
  id: "app-1",
  name: "api",
  stagingBranch: "main",
  environments: [
    { name: "staging", port: 20000, releaseId: null, activeColor: "blue" },
    {
      name: "production",
      port: 20001,
      releaseId: "abcdef12-3456-7890-abcd-ef1234567890",
      activeColor: "blue",
    },
  ],
};

const SHA = "a".repeat(40);

describe("bunstation CLI arguments", () => {
  test("parses commands, flags and positionals", () => {
    expect(
      parseCliArgs([
        "dashboard",
        "--host",
        "root@vps",
        "--ssh-port",
        "2222",
        "--local-port=8777",
        "--no-open",
      ]),
    ).toEqual({
      command: "dashboard",
      positionals: [],
      host: "root@vps",
      sshPort: 2222,
      localPort: 8777,
      noOpen: true,
      sha: null,
      ref: null,
      release: null,
      wait: false,
    });
    expect(parseCliArgs(["open", "-H", "root@vps"]).command).toBe("dashboard");
    const deploy = parseCliArgs([
      "deploy",
      "api",
      "--sha",
      SHA.toUpperCase(),
      "--ref",
      "refs/heads/release",
      "--wait",
    ]);
    expect(deploy).toMatchObject({
      command: "deploy",
      positionals: ["api"],
      sha: SHA,
      ref: "refs/heads/release",
      wait: true,
    });
    expect(parseCliArgs(["--help"]).command).toBe("help");
    expect(parseCliArgs(["status", "--host", "root@vps"]).host).toBe(
      "root@vps",
    );
    expect(
      parseCliArgs(["upgrade", "--host", "root@vps", "--release", "v0.2.0"])
        .release,
    ).toBe("v0.2.0");
  });

  test("rejects bad flags with a usage exit code", async () => {
    expect(() => parseCliArgs(["status", "--host"])).toThrow(CliError);
    expect(() => parseCliArgs(["status", "--local-port", "abc"])).toThrow(
      "must be a port number",
    );
    expect(() => parseCliArgs(["status", "--local-port", "70000"])).toThrow(
      "between 1 and 65535",
    );
    expect(() => parseCliArgs(["status", "--nope", "1"])).toThrow(
      "Unknown option: --nope",
    );
    const fake = createFakeIo();
    expect(await main(["status"], fake.io)).toBe(2);
    expect(fake.errors.join("\n")).toContain("--host");
    expect(await main(["wat", "--host", "root@vps"], fake.io)).toBe(2);
    expect(fake.errors.join("\n")).toContain("Unknown command: wat");
    expect(await main(["--help"], fake.io)).toBe(0);
    expect(fake.logs.at(-1)).toContain("Usage: bunstation");
  });

  test("builds SSH and tunnel commands with safe remote quoting", () => {
    expect(tunnelArgs("root@vps", null, 7777)).toEqual([
      "ssh",
      "-N",
      "-L",
      "7777:127.0.0.1:7777",
      "root@vps",
    ]);
    expect(tunnelArgs("root@vps", 2222, 8777)).toEqual([
      "ssh",
      "-N",
      "-p",
      "2222",
      "-L",
      "8777:127.0.0.1:7777",
      "root@vps",
    ]);

    const command = apiCommand(
      "root@vps",
      2222,
      "POST",
      "/apps/app-1/environments/staging/deployments",
      { appId: "app-1", env: "staging", ref: "refs/heads/main" },
    );
    expect(command.slice(0, 3)).toEqual(["ssh", "-p", "2222"]);
    expect(command[3]).toBe("root@vps");
    const remote = command[4]!;
    expect(remote).toContain("'curl' '-fsS' '-X' 'POST'");
    expect(remote).toContain(
      `'-d' '{"appId":"app-1","env":"staging","ref":"refs/heads/main"}'`,
    );
    expect(remote).toContain(
      "'http://127.0.0.1:7777/api/v1/apps/app-1/environments/staging/deployments'",
    );
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(apiCommand("root@vps", null, "GET", "/health")).toEqual([
      "ssh",
      "root@vps",
      "'curl' '-fsS' '-X' 'GET' '-H' 'content-type: application/json' 'http://127.0.0.1:7777/api/v1/health'",
    ]);
  });
});

describe("bunstation CLI commands", () => {
  test("dashboard opens the tunnel, waits for health and opens a browser", async () => {
    const fake = createFakeIo();
    expect(
      await main(
        ["dashboard", "--host", "root@vps", "--local-port", "8777"],
        fake.io,
      ),
    ).toBe(0);
    expect(fake.tunnels).toEqual([
      ["ssh", "-N", "-L", "8777:127.0.0.1:7777", "root@vps"],
    ]);
    expect(fake.browser).toEqual(["http://127.0.0.1:8777/"]);
    expect(fake.logs.join("\n")).toContain(
      "Dashboard tunnel is open: http://127.0.0.1:8777/",
    );

    const quiet = createFakeIo({ tunnelReady: false });
    expect(
      await main(["dashboard", "--host", "root@vps", "--no-open"], quiet.io),
    ).toBe(0);
    expect(quiet.browser).toEqual([]);
    expect(quiet.sleeps).toHaveLength(30);
    expect(quiet.logs.join("\n")).toContain("not answering yet");

    const tunnel = createFakeIo();
    expect(await main(["tunnel", "--host", "root@vps"], tunnel.io)).toBe(0);
    expect(tunnel.browser).toEqual([]);
    expect(tunnel.logs.join("\n")).toContain("Dashboard tunnel is open");

    const failed = createFakeIo({ tunnelExit: 255 });
    expect(await main(["tunnel", "--host", "root@vps"], failed.io)).toBe(255);
    expect(failed.errors.join("\n")).toContain("ssh exited with code 255");
    expect(failed.errors.join("\n")).toContain("pass --ssh-port <n>");

    const failedWithPort = createFakeIo({ tunnelExit: 255 });
    expect(
      await main(
        ["tunnel", "--host", "root@vps", "--ssh-port", "20142"],
        failedWithPort.io,
      ),
    ).toBe(255);
    expect(failedWithPort.tunnels[0]).toEqual([
      "ssh",
      "-N",
      "-p",
      "20142",
      "-L",
      "7777:127.0.0.1:7777",
      "root@vps",
    ]);
    expect(failedWithPort.errors.join("\n")).not.toContain("--ssh-port");

    process.env.BUNSTATION_HOST = "root@envhost";
    const envHost = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          name: "bunstation",
          version: "0.1.0",
        }),
        stderr: "",
      }),
    });
    expect(await main(["status"], envHost.io)).toBe(0);
    delete process.env.BUNSTATION_HOST;
    expect(envHost.runs[0]!.argv[1]).toBe("root@envhost");
  });

  test("status, apps and logs read JSON from the agent over SSH", async () => {
    const status = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          name: "bunstation",
          version: "0.1.0",
        }),
        stderr: "",
      }),
    });
    expect(await main(["status", "--host", "root@vps"], status.io)).toBe(0);
    expect(status.logs.join("\n")).toContain(
      "bunstation 0.1.0 is up on root@vps",
    );

    const apps = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({ apps: [APP] }),
        stderr: "",
      }),
    });
    expect(await main(["apps", "--host", "root@vps"], apps.io)).toBe(0);
    expect(apps.logs.join("\n")).toBe(
      "api  staging:20000 release none  production:20001 blue release abcdef12",
    );

    const empty = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({ apps: [] }),
        stderr: "",
      }),
    });
    expect(await main(["apps", "--host", "root@vps"], empty.io)).toBe(0);
    expect(empty.logs.join("\n")).toBe("No apps yet.");

    const logs = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({ lines: ["line one", "line two"] }),
        stderr: "",
      }),
    });
    expect(await main(["logs", "dep-1", "--host", "root@vps"], logs.io)).toBe(
      0,
    );
    expect(logs.logs).toEqual(["line one", "line two"]);

    const noLines = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({ lines: [] }),
        stderr: "",
      }),
    });
    expect(
      await main(["logs", "dep-1", "--host", "root@vps"], noLines.io),
    ).toBe(0);
    expect(noLines.logs.join("\n")).toBe("(no stored log lines)");

    const sshFail = createFakeIo({
      run: () => ({ code: 255, stdout: "", stderr: "ssh: connect refused" }),
    });
    expect(await main(["status", "--host", "root@vps"], sshFail.io)).toBe(1);
    expect(sshFail.errors.join("\n")).toContain(
      "Agent request failed over SSH (GET /health): ssh: connect refused",
    );
    expect(sshFail.errors.join("\n")).toContain("pass --ssh-port <n>");

    const notJson = createFakeIo({
      run: () => ({ code: 0, stdout: "<html>", stderr: "" }),
    });
    expect(await main(["status", "--host", "root@vps"], notJson.io)).toBe(1);
    expect(notJson.errors.join("\n")).toContain("returned non-JSON");

    const envelope = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({
          error: { code: "APP_NOT_FOUND", message: "App not found" },
        }),
        stderr: "",
      }),
    });
    expect(await main(["apps", "--host", "root@vps"], envelope.io)).toBe(1);
    expect(envelope.errors.join("\n")).toContain(
      "APP_NOT_FOUND: App not found",
    );
  });

  test("deploy resolves the app, posts JSON and can wait for the result", async () => {
    const calls: string[][] = [];
    const deploy = createFakeIo({
      run: (argv) => {
        calls.push(argv);
        const remote = argv.at(-1) ?? "";
        if (remote.includes("GET") && remote.includes("/api/v1/apps'")) {
          return {
            code: 0,
            stdout: JSON.stringify({ apps: [APP] }),
            stderr: "",
          };
        }
        if (remote.includes("POST")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              deployment: {
                id: "dep-1",
                status: "queued",
                error: null,
              },
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            deployment: { id: "dep-1", status: "live", error: null },
          }),
          stderr: "",
        };
      },
    });
    expect(
      await main(
        ["deploy", "api", "--sha", SHA, "--host", "root@vps"],
        deploy.io,
      ),
    ).toBe(0);
    expect(calls).toHaveLength(2);
    const post = calls[1]!.at(-1)!;
    expect(post).toContain("POST");
    expect(post).toContain(`"ref":"refs/heads/main"`);
    expect(post).toContain(`"sha":"${SHA}"`);
    expect(post).toContain(`"env":"staging"`);
    expect(deploy.logs.join("\n")).toContain(
      "Queued deployment dep-1 for api (staging, refs/heads/main @ aaaaaaa)",
    );

    const waitCalls: string[][] = [];
    const wait = createFakeIo({
      run: (argv) => {
        waitCalls.push(argv);
        const remote = argv.at(-1) ?? "";
        if (remote.includes("GET") && remote.includes("/api/v1/apps'")) {
          return {
            code: 0,
            stdout: JSON.stringify({ apps: [APP] }),
            stderr: "",
          };
        }
        if (remote.includes("POST")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              deployment: { id: "dep-1", status: "queued", error: null },
            }),
            stderr: "",
          };
        }
        const live = waitCalls.length >= 4;
        return {
          code: 0,
          stdout: JSON.stringify({
            deployment: {
              id: "dep-1",
              status: live ? "live" : "building",
              error: null,
            },
          }),
          stderr: "",
        };
      },
    });
    expect(
      await main(
        ["deploy", "api", "--sha", SHA, "--wait", "--host", "root@vps"],
        wait.io,
      ),
    ).toBe(0);
    expect(wait.logs.join("\n")).toContain("Deployment dep-1: live");
    expect(wait.sleeps).toEqual([1000]);

    const failed = createFakeIo({
      run: (argv) => {
        const remote = argv.at(-1) ?? "";
        if (remote.includes("/api/v1/apps'")) {
          return {
            code: 0,
            stdout: JSON.stringify({ apps: [APP] }),
            stderr: "",
          };
        }
        if (remote.includes("POST")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              deployment: { id: "dep-2", status: "queued", error: null },
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            deployment: {
              id: "dep-2",
              status: "failed",
              error: "Health check failed",
            },
          }),
          stderr: "",
        };
      },
    });
    expect(
      await main(
        ["deploy", "api", "--sha", SHA, "--wait", "--host", "root@vps"],
        failed.io,
      ),
    ).toBe(1);
    expect(failed.errors.join("\n")).toContain("Health check failed");

    const badSha = createFakeIo();
    expect(
      await main(
        ["deploy", "api", "--sha", "abc", "--host", "root@vps"],
        badSha.io,
      ),
    ).toBe(2);
    expect(badSha.errors.join("\n")).toContain("--sha <40-hex commit SHA>");

    const noApp = createFakeIo();
    expect(await main(["deploy"], noApp.io)).toBe(2);

    const missing = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({ apps: [APP] }),
        stderr: "",
      }),
    });
    expect(
      await main(
        ["deploy", "nope", "--sha", SHA, "--host", "root@vps"],
        missing.io,
      ),
    ).toBe(1);
    expect(missing.errors.join("\n")).toContain("App 'nope' was not found");
  });

  test("backup and backups use the agent backup API over SSH", async () => {
    const backup = {
      id: "abcdef12-3456-7890-abcd-ef1234567890",
      reason: "manual",
      createdAt: "2026-01-01T00:00:00.000Z",
      dbBytes: 4096,
      envFiles: [{ app: "api", file: "staging.env", bytes: 12 }],
      totalBytes: 4108,
    };
    const created = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({ backup }),
        stderr: "",
      }),
    });
    expect(await main(["backup", "--host", "root@vps"], created.io)).toBe(0);
    expect(created.logs.join("\n")).toContain(
      "Agent backup abcdef12-3456-7890-abcd-ef1234567890 taken (1 env file, 4108 bytes)",
    );
    expect(created.runs[0]!.argv.at(-1)).toContain("'-X' 'POST'");
    expect(created.runs[0]!.argv.at(-1)).toContain("api/v1/agent-backups'");

    const listed = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({ backups: [backup] }),
        stderr: "",
      }),
    });
    expect(await main(["backups", "--host", "root@vps"], listed.io)).toBe(0);
    expect(listed.logs.join("\n")).toBe(
      "abcdef12  manual  2026-01-01T00:00:00.000Z  1 env file  4108 bytes",
    );

    const empty = createFakeIo({
      run: () => ({
        code: 0,
        stdout: JSON.stringify({ backups: [] }),
        stderr: "",
      }),
    });
    expect(await main(["backups", "--host", "root@vps"], empty.io)).toBe(0);
    expect(empty.logs.join("\n")).toBe("No agent backups yet.");
  });

  test("drill and upload act on a snapshot through the app", async () => {
    const drill = createFakeIo({
      run: (argv) => {
        const remote = argv.at(-1) ?? "";
        if (remote.includes("/api/v1/apps'")) {
          return {
            code: 0,
            stdout: JSON.stringify({ apps: [APP] }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            drill: {
              snapshot: { id: "snap-1234" },
              files: [{ path: "app.db", bytes: 10, tables: 2 }],
            },
          }),
          stderr: "",
        };
      },
    });
    expect(
      await main(["drill", "api", "snap-1234", "--host", "root@vps"], drill.io),
    ).toBe(0);
    expect(drill.logs.join("\n")).toBe(
      "Drill passed for snapshot snap-123: 1 SQLite file passed integrity_check.",
    );
    expect(drill.runs[1]!.argv.at(-1)).toContain(
      "api/v1/apps/app-1/snapshots/snap-1234/drill'",
    );

    const upload = createFakeIo({
      run: (argv) => {
        const remote = argv.at(-1) ?? "";
        if (remote.includes("/api/v1/apps'")) {
          return {
            code: 0,
            stdout: JSON.stringify({ apps: [APP] }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            upload: {
              snapshotId: "snap-1234",
              bucket: "bucket-1",
              keys: ["a", "b"],
            },
          }),
          stderr: "",
        };
      },
    });
    expect(
      await main(
        ["upload", "api", "snap-1234", "--host", "root@vps"],
        upload.io,
      ),
    ).toBe(0);
    expect(upload.logs.join("\n")).toBe(
      "Uploaded snapshot snap-123 to bucket-1 (2 objects).",
    );

    const missing = createFakeIo();
    expect(await main(["drill", "api", "--host", "root@vps"], missing.io)).toBe(
      2,
    );
    expect(missing.errors.join("\n")).toContain(
      "drill needs an app and snapshot id",
    );
  });

  test("upgrade downloads the release over SSH, restarts the agent and reports versions", async () => {
    const latest = createFakeIo({
      run: () => ({
        code: 0,
        stdout:
          "[bunstation] downloading the latest Bunstation release for linux-x64\n" +
          "[bunstation] checksum verified\n" +
          "[bunstation] restarting bunstation.service\n" +
          "[bunstation] upgraded Bunstation 0.1.0 -> 0.2.0\n",
        stderr: "",
      }),
    });
    expect(await main(["upgrade", "--host", "root@vps"], latest.io)).toBe(0);
    expect(latest.runs[0]!.argv.slice(0, 2)).toEqual(["ssh", "root@vps"]);
    const script = latest.runs[0]!.argv[2]!;
    expect(script).toContain(
      "https://github.com/rifaldhiaw/Bunstation/releases/latest/download",
    );
    expect(script).toContain('ASSET="bunstation-linux-$ARCH.aot"');
    expect(script).toContain("SHA256SUMS");
    expect(script).toContain('INSTALL_DIR="/opt/bunstation"');
    expect(script).toContain('AOT="$INSTALL_DIR/bunstation.aot"');
    expect(script).toContain("systemctl restart bunstation.service");
    expect(latest.logs).toContain(
      "[bunstation] upgraded Bunstation 0.1.0 -> 0.2.0",
    );

    const pinned = createFakeIo({
      run: () => ({
        code: 0,
        stdout: "[bunstation] Bunstation 0.2.0 is running\n",
        stderr: "",
      }),
    });
    expect(
      await main(
        [
          "upgrade",
          "--host",
          "root@vps",
          "--ssh-port",
          "20142",
          "--release",
          "v0.2.0",
        ],
        pinned.io,
      ),
    ).toBe(0);
    expect(pinned.runs[0]!.argv.slice(0, 4)).toEqual([
      "ssh",
      "-p",
      "20142",
      "root@vps",
    ]);
    expect(pinned.runs[0]!.argv[4]).toContain(
      "https://github.com/rifaldhiaw/Bunstation/releases/download/v0.2.0",
    );
    expect(pinned.runs[0]!.argv[4]).toContain("RELEASE='v0.2.0'");
    expect(pinned.logs).toContain("[bunstation] Bunstation 0.2.0 is running");

    const failed = createFakeIo({
      run: () => ({
        code: 1,
        stdout: "[bunstation] downloading the latest Bunstation release",
        stderr:
          "[bunstation] SHA256 checksum mismatch for bunstation-linux-x64.aot.",
      }),
    });
    expect(await main(["upgrade", "--host", "root@vps"], failed.io)).toBe(1);
    expect(failed.errors.join("\n")).toContain(
      "Upgrade failed on root@vps over SSH: [bunstation] SHA256 checksum mismatch",
    );

    const sshFail = createFakeIo({
      run: () => ({ code: 255, stdout: "", stderr: "ssh: connect refused" }),
    });
    expect(await main(["upgrade", "--host", "root@vps"], sshFail.io)).toBe(1);
    expect(sshFail.errors.join("\n")).toContain("pass --ssh-port <n>");

    const badRelease = createFakeIo();
    expect(
      await main(
        ["upgrade", "--host", "root@vps", "--release", ""],
        badRelease.io,
      ),
    ).toBe(2);
    expect(badRelease.errors.join("\n")).toContain(
      "--release needs a release tag",
    );
    expect(badRelease.runs).toHaveLength(0);

    const custom = upgradeScript({
      repo: "acme/bunstation-fork",
      release: "v1.2.3",
    });
    expect(custom).toContain(
      "https://github.com/acme/bunstation-fork/releases/download/v1.2.3",
    );
  });
});
