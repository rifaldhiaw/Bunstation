import { streamLines } from "./stream.ts";

export interface LocalCloudflaredOptions {
  path?: string;
  log?: (line: string) => void;
}

export interface Cloudflared {
  readonly running: boolean;
  readonly error: string | null;
  start(token: string): void;
  stop(): Promise<void>;
  shutdown?(): Promise<void>;
}

export class LocalCloudflared implements Cloudflared {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private token: string | null = null;
  private intentionalStop = false;
  private lastError: string | null = null;

  constructor(private readonly options: LocalCloudflaredOptions = {}) {}

  get running(): boolean {
    return this.proc !== null;
  }

  get error(): string | null {
    return this.lastError;
  }

  start(token: string): void {
    if (this.proc !== null && this.token === token) return;
    this.stopSync();
    this.token = token;
    this.intentionalStop = false;
    this.lastError = null;

    try {
      const proc = Bun.spawn({
        cmd: [
          this.options.path ?? "cloudflared",
          "tunnel",
          "--no-autoupdate",
          "run",
          "--token",
          token,
        ],
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      this.proc = proc;
      const log = this.options.log ?? (() => {});
      void streamLines(proc.stdout, (line) =>
        log(`[cloudflared] ${line}`),
      ).catch(() => {});
      void streamLines(proc.stderr, (line) =>
        log(`[cloudflared] ${line}`),
      ).catch(() => {});
      void proc.exited.then(
        (code) => {
          if (this.proc !== proc) return;
          this.proc = null;
          if (!this.intentionalStop) {
            this.lastError = `cloudflared exited with code ${code}`;
            log(`[cloudflared] exited with code ${code}`);
          }
        },
        () => {
          if (this.proc === proc) this.proc = null;
        },
      );
    } catch (error) {
      this.proc = null;
      this.lastError = error instanceof Error ? error.message : String(error);
    }
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    this.token = null;
    this.intentionalStop = true;
    if (!proc) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      // already gone
    }
    const stopped = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(2000).then(() => false),
    ]);
    if (!stopped) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already gone
      }
      await proc.exited;
    }
  }

  private stopSync(): void {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    try {
      proc.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
}
