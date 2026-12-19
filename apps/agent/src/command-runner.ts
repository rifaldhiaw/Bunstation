import { streamLines } from "./stream.ts";

export interface CommandOptions {
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
  timeoutMs: number;
  log: (line: string) => void;
}

export interface CommandResult {
  code: number;
}

export class CommandError extends Error {
  constructor(
    message: string,
    public readonly code: number | null,
  ) {
    super(message);
    this.name = "CommandError";
  }
}

export async function runCommand(
  command: string[],
  options: CommandOptions,
): Promise<CommandResult> {
  if (options.signal.aborted) {
    throw new CommandError("Command aborted before it started", null);
  }

  const proc = Bun.spawn({
    cmd: command,
    cwd: options.cwd,
    env: options.env,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let aborted = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const terminate = (): void => {
    try {
      proc.kill("SIGTERM");
    } catch {
      // already gone
    }
    if (killTimer === null) {
      killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 2000);
    }
  };

  const timeoutTimer = setTimeout(
    () => {
      timedOut = true;
      terminate();
    },
    Math.max(1, options.timeoutMs),
  );

  const onAbort = (): void => {
    aborted = true;
    terminate();
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const [code] = await Promise.all([
      proc.exited,
      streamLines(proc.stdout, options.log),
      streamLines(proc.stderr, options.log),
    ]);

    if (aborted) throw new CommandError("Command aborted", code);
    if (timedOut) {
      throw new CommandError(
        `Command timed out after ${options.timeoutMs} ms`,
        code,
      );
    }
    return { code };
  } finally {
    clearTimeout(timeoutTimer);
    if (killTimer !== null) clearTimeout(killTimer);
    options.signal.removeEventListener("abort", onAbort);
  }
}
