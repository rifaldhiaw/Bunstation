# Decisions

Short records of choices that shaped v1, kept next to the tracker and
design so the reasoning is not lost.

## API schemas: stay type-only for v1

The oRPC contract in `packages/api` uses type-only schemas
(`orpcType<T>()`), and every service validates its input and returns
the existing `{ "error": { "code", "message" } }` envelope. OpenAPI
metadata gives each procedure its method, path and success status, so
the typed client and `POST /github` routing stay the same.

The alternative was moving validation into runtime schemas (Zod or
Valibot). Both add code to the AOT program: Zod about 0.7 MB and
Valibot about 1 MB in the AOT probes, on top of a 6.3 MB agent where
type-checking at build is the deploy gate already. Service validation
also lets rules that span fields or the database (port ranges, GitHub
URLs, snapshot names, runtime checks) live in one place with stable
error codes and HTTP statuses.

**Decision:** stay type-only for v1. Revisit if a machine-readable
OpenAPI document with input/output schemas is wanted by third-party
clients, and measure the AOT size again before adding Zod or Valibot.
The 405-by-handling and error-envelope tests already pin the HTTP
behaviour; `bun check --no-script` pins the TypeScript contract.

## "Separate per-env secret files": covered by env files + backups

The README once promised "separate per-env secret files" as something
left to build, while env files were already per environment and
root-owned. Two readings were possible:

1. a separate mechanism that splits secrets out of the env files, or
2. the per-environment env files themselves, kept out of the app's
   reach and backed up.

Reading 1 would duplicate what env files already do: each environment
has its own root-owned 0600 env file (`/var/lib/bunstation/apps/
<app>/env/staging.env`, `production-blue.env`, `production-green.env`),
values are encrypted at rest in the control DB with `secrets.key`, and
systemd reads the file as root before dropping to `app-<name>`. A
separate secrets store would add another secret to manage and decrypt
at start for no boundary that env files do not already draw.

**Decision:** reading 2. The feature is the per-environment env files,
which are already built and now covered by the agent's own backups
(`backups.ts` copies every `apps/<app>/env/*.env` with the control DB).
No separate per-env secret-file mechanism is planned for v1; a dedicated
secrets manager or rotation is out of v1.
