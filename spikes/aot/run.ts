import {
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

interface FixtureReport {
  ok: boolean;
  argv: string[];
  env: {
    SPIKE_ENV: string | null;
    SPIKE_DOTENV_ONLY: string | null;
  };
  execPath: string;
  bunVersion: string;
  cwd: string;
  sqlite: { ok: boolean; path?: string; error?: string } | null;
  rssBytes: number;
  fnToString: string;
}

const spikeDir = import.meta.dir;
const workDir = join(spikeDir, ".work");
const fixtureDir = join(spikeDir, "fixture");
const bun = process.execPath;

const fixtureApp = join(fixtureDir, "app.ts");
const serverApp = join(fixtureDir, "server.ts");
const badApp = join(spikeDir, "type-error", "bad.ts");
const minimalApp = join(fixtureDir, "minimal.ts");

const aotPath = join(workDir, "fixture.aot");
const serverAotPath = join(workDir, "server.aot");
const badAotPath = join(workDir, "bad.aot");
const minimalAotPath = join(workDir, "minimal.aot");
const standalonePath = join(workDir, "minimal");

const runCwd = join(workDir, "run-cwd");
const dataDir = join(runCwd, "data");
const timingCwd = join(workDir, "timing-cwd");

rmSync(workDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });
mkdirSync(timingCwd, { recursive: true });
writeFileSync(join(runCwd, ".env"), "SPIKE_DOTENV_ONLY=from-dotenv\n");

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      key !== "SPIKE_DOTENV_ONLY" &&
      key !== "BUN_OPTIONS"
    ) {
      env[key] = value;
    }
  }
  return { ...env, ...extra };
}

function runSync(
  command: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
  } = {},
): ProcessResult {
  const started = performance.now();
  const proc = Bun.spawnSync(command, {
    cwd: options.cwd ?? workDir,
    env: options.env ?? cleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    durationMs: performance.now() - started,
  };
}

function parseFixture(stdout: string): FixtureReport | null {
  const lines = stdout.trim().split("\n");
  const last = lines.at(-1);
  if (!last) return null;
  try {
    return JSON.parse(last) as FixtureReport;
  } catch {
    return null;
  }
}

interface ServerReport {
  status?: number;
  body?: string;
  port?: number;
  argv?: string[];
  execPath?: string;
}

function parseServerReport(stdout: string): ServerReport | null {
  const lines = stdout.trim().split("\n");
  const last = lines.at(-1);
  if (!last) return null;
  try {
    return JSON.parse(last) as ServerReport;
  } catch {
    return null;
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fail(message: string): never {
  console.error(`\nspike failed: ${message}`);
  process.exit(1);
}

const report: Record<string, unknown> = {
  bun: {
    path: bun,
    version: runSync([bun, "--version"]).stdout.trim(),
  },
};
const timingEnv = cleanEnv({ SPIKE_ENV: "timing" });

// 1. Primary compile: shared runtime, no runtime bundled.
const primaryBuild = runSync(
  [bun, "compile", "--no-compile-runtime", fixtureApp, "--outfile", aotPath],
  { cwd: spikeDir, env: cleanEnv({ NODE_ENV: "production" }) },
);
if (primaryBuild.code !== 0 || !existsSync(aotPath)) {
  fail(
    `primary compile failed (code ${primaryBuild.code})\n${primaryBuild.stderr}`,
  );
}
const aotBytes = statSync(aotPath).size;

// 2. Run the program file on the shared runtime.
const runEnv = cleanEnv({
  SPIKE_ENV: "injected",
  DATA_DIR: dataDir,
});
const aotRun = runSync(
  [bun, "--aot-program-file", aotPath, "inspect", "alpha", "--extra"],
  { cwd: runCwd, env: runEnv },
);
const aotReport = parseFixture(aotRun.stdout);
if (aotRun.code !== 0 || !aotReport) {
  fail(
    `running the program file failed (code ${aotRun.code})\nstdout: ${aotRun.stdout}\nstderr: ${aotRun.stderr}`,
  );
}

// 3. Is .env autoloaded by the shared runtime? Try disabling it two ways.
const noEnvViaOptions = runSync(
  [bun, "--aot-program-file", aotPath, "inspect"],
  { cwd: runCwd, env: { ...runEnv, BUN_OPTIONS: "--no-env-file" } },
);
const noEnvViaFlagBefore = runSync(
  [bun, "--no-env-file", "--aot-program-file", aotPath, "inspect"],
  { cwd: runCwd, env: runEnv },
);
const flagAfterProgramFile = runSync(
  [bun, "--aot-program-file", aotPath, "--no-env-file", "inspect"],
  { cwd: runCwd, env: runEnv },
);

// 3b. A compiled Bun.serve server: compile, self-fetch and respond.
const serverBuild = runSync(
  [
    bun,
    "compile",
    "--no-compile-runtime",
    serverApp,
    "--outfile",
    serverAotPath,
  ],
  { cwd: spikeDir, env: cleanEnv({ NODE_ENV: "production" }) },
);
const serverRun =
  serverBuild.code === 0 && existsSync(serverAotPath)
    ? runSync([bun, "--aot-program-file", serverAotPath], {
        cwd: timingCwd,
        env: timingEnv,
      })
    : null;
const serverReport = serverRun ? parseServerReport(serverRun.stdout) : null;

// 4. Compare with running the source on the JIT.
const sourceRun = runSync([bun, fixtureApp, "inspect"], {
  cwd: runCwd,
  env: runEnv,
});
const sourceReport = parseFixture(sourceRun.stdout);

// 5. Type error stops the build and writes no artifact.
const badBuild = runSync(
  [bun, "compile", "--no-compile-runtime", badApp, "--outfile", badAotPath],
  { cwd: spikeDir, env: cleanEnv({ NODE_ENV: "production" }) },
);

// 6. Sizes: program file vs trimmed standalone executable.
const minimalBuild = runSync(
  [
    bun,
    "compile",
    "--no-compile-runtime",
    minimalApp,
    "--outfile",
    minimalAotPath,
  ],
  { cwd: spikeDir, env: cleanEnv({ NODE_ENV: "production" }) },
);
const standaloneBuild = runSync(
  [bun, "compile", "--trim", minimalApp, "--outfile", standalonePath],
  { cwd: spikeDir, env: cleanEnv({ NODE_ENV: "production" }) },
);

// 7. Cold process startup: program file vs source, 9 runs each.
const aotTimes: number[] = [];
const sourceTimes: number[] = [];
for (let index = 0; index < 9; index++) {
  aotTimes.push(
    runSync([bun, "--aot-program-file", aotPath, "inspect"], {
      cwd: timingCwd,
      env: timingEnv,
    }).durationMs,
  );
  sourceTimes.push(
    runSync([bun, fixtureApp, "inspect"], {
      cwd: timingCwd,
      env: timingEnv,
    }).durationMs,
  );
}

const noEnvReport = parseFixture(noEnvViaOptions.stdout);
const flagBeforeReport = parseFixture(noEnvViaFlagBefore.stdout);
const flagAfterReport = parseFixture(flagAfterProgramFile.stdout);

report.compile = {
  code: primaryBuild.code,
  durationMs: Math.round(primaryBuild.durationMs),
  artifactBytes: aotBytes,
  artifactHuman: formatBytes(aotBytes),
  stderr: primaryBuild.stderr.trim(),
};

report.aotRun = {
  code: aotRun.code,
  durationMs: Math.round(aotRun.durationMs),
  argv: aotReport.argv,
  argsPassed:
    aotReport.argv.includes("alpha") && aotReport.argv.includes("--extra"),
  env: aotReport.env,
  envInjected: aotReport.env.SPIKE_ENV === "injected",
  dotenvLeaked: aotReport.env.SPIKE_DOTENV_ONLY !== null,
  execPath: aotReport.execPath,
  bunVersion: aotReport.bunVersion,
  cwd: aotReport.cwd,
  sqlite: aotReport.sqlite,
  sqliteOk: aotReport.sqlite?.ok === true,
  rssBytes: aotReport.rssBytes,
  rssHuman: formatBytes(aotReport.rssBytes),
  functionSourceEmbedded: aotReport.fnToString.includes("return"),
};

report.dotenvAutoload = {
  note: "run-cwd has a .env with SPIKE_DOTENV_ONLY=from-dotenv; env does not have that variable",
  leakedWithAotProgramFile: aotReport.env.SPIKE_DOTENV_ONLY,
  leakedWithSourceRun: sourceReport?.env.SPIKE_DOTENV_ONLY ?? null,
  disabledViaBunOptions: {
    code: noEnvViaOptions.code,
    parsed: noEnvReport !== null,
    leaked: noEnvReport?.env.SPIKE_DOTENV_ONLY ?? null,
  },
  noEnvFileFlagBeforeAotProgramFile: {
    code: noEnvViaFlagBefore.code,
    parsed: flagBeforeReport !== null,
    leaked: flagBeforeReport?.env.SPIKE_DOTENV_ONLY ?? null,
  },
  noEnvFileFlagAfterAotProgramFile: {
    code: flagAfterProgramFile.code,
    parsed: flagAfterReport !== null,
    leaked: flagAfterReport?.env.SPIKE_DOTENV_ONLY ?? null,
    argv: flagAfterReport?.argv ?? null,
  },
};

report.server = {
  compile: {
    code: serverBuild.code,
    durationMs: Math.round(serverBuild.durationMs),
    artifactBytes: existsSync(serverAotPath)
      ? statSync(serverAotPath).size
      : null,
    artifactHuman: existsSync(serverAotPath)
      ? formatBytes(statSync(serverAotPath).size)
      : null,
    stderr: serverBuild.stderr.trim(),
  },
  run: serverRun
    ? {
        code: serverRun.code,
        durationMs: Math.round(serverRun.durationMs),
        status: serverReport?.status ?? null,
        body: serverReport?.body ?? null,
        port: serverReport?.port ?? null,
        execPath: serverReport?.execPath ?? null,
        ok:
          serverRun.code === 0 &&
          serverReport?.status === 200 &&
          serverReport?.body === "aot-server-ok",
      }
    : null,
};

report.typeErrorBuild = {
  code: badBuild.code,
  artifactWritten: existsSync(badAotPath),
  durationMs: Math.round(badBuild.durationMs),
  stderr: badBuild.stderr.trim().split("\n").slice(0, 6).join("\n"),
};

report.sizes = {
  helloProgramFile: {
    code: minimalBuild.code,
    bytes: existsSync(minimalAotPath) ? statSync(minimalAotPath).size : null,
    human: existsSync(minimalAotPath)
      ? formatBytes(statSync(minimalAotPath).size)
      : null,
  },
  helloTrimmedStandalone: {
    code: standaloneBuild.code,
    bytes: existsSync(standalonePath) ? statSync(standalonePath).size : null,
    human: existsSync(standalonePath)
      ? formatBytes(statSync(standalonePath).size)
      : null,
    buildMs: Math.round(standaloneBuild.durationMs),
  },
};

report.startup = {
  runs: 9,
  note: "wall time to spawn each process and exit; cold process startup with no DATA_DIR",
  aotProgramFileMs: {
    median: Number(median(aotTimes).toFixed(2)),
    samples: aotTimes.map((value) => Number(value.toFixed(2))),
  },
  sourceMs: {
    median: Number(median(sourceTimes).toFixed(2)),
    samples: sourceTimes.map((value) => Number(value.toFixed(2))),
  },
  speedup: Number((median(sourceTimes) / median(aotTimes)).toFixed(2)),
};

writeFileSync(
  join(workDir, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

console.log(JSON.stringify(report, null, 2));
