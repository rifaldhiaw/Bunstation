import {
  ARTIFACT_MODES,
  DEPLOY_MODES,
  parseGitHubRepoUrl,
  type App,
  type ArtifactMode,
  type CreateAppInput,
  type DeployMode,
  type UpdateAppInput,
} from "@bunstation/shared";
import type { ChoiceGlyphName } from "../components/icons.tsx";
import { ApiError } from "./api.ts";
import { errorMessage } from "./format.ts";

export type AppShape = "static" | "bun" | "nitro" | "start" | "detect";

export type PathField =
  | "rootDirectory"
  | "entry"
  | "outputDirectory"
  | "healthPath"
  | "stagingBranch";

export type AppField =
  "name" | "repoUrl" | "artifactMode" | "deployMode" | PathField;

export type ShapeField = PathField | "artifactMode";

export interface AppFormDraft {
  name: string;
  repoUrl: string;
  rootDirectory: string;
  entry: string;
  outputDirectory: string;
  healthPath: string;
  stagingBranch: string;
  artifactMode: ArtifactMode;
  deployMode: DeployMode;
}

export const APP_FORM_DEFAULTS: AppFormDraft = {
  name: "",
  repoUrl: "",
  rootDirectory: "",
  entry: "",
  outputDirectory: "",
  healthPath: "/",
  stagingBranch: "main",
  artifactMode: "source",
  deployMode: "push",
};

const APP_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

export interface ShapeChoice {
  value: AppShape;
  title: string;
  note: string;
  badge?: string;
  glyph: ChoiceGlyphName;
}

export const SHAPE_CHOICES: readonly ShapeChoice[] = [
  {
    value: "static",
    title: "Static site",
    note: "A built folder (Vite, React Router) served with an index.html fallback.",
    badge: "No process",
    glyph: "static",
  },
  {
    value: "bun",
    title: "Bun server",
    note: "Bun.serve, Hono, Elysia or any Bun entry.",
    badge: "Shared runtime",
    glyph: "bun",
  },
  {
    value: "nitro",
    title: "Nitro",
    note: "Runs a Nitro .output server, including Vite projects using the Nitro plugin.",
    glyph: "nitro",
  },
  {
    value: "start",
    title: "Fullstack server",
    note: "Runs the package start script after the build (React Router SSR and similar frameworks).",
    glyph: "bun",
  },
  {
    value: "detect",
    title: "Decide after build",
    note: "Let the actual build output decide: Nitro .output, server build, static folder or Bun entry.",
    glyph: "detect",
  },
];

export interface ArtifactChoice {
  value: ArtifactMode;
  title: string;
  note: string;
  badge?: string;
  glyph: ChoiceGlyphName;
}

export const ARTIFACT_CHOICES: Record<ArtifactMode, ArtifactChoice> = {
  source: {
    value: "source",
    title: "Source",
    note: "Runs your built tree with the shared Bun. Native modules and files beside the code work.",
    badge: "Recommended",
    glyph: "source",
  },
  bundle: {
    value: "bundle",
    title: "Bundle",
    note: "Builds one minified app.js; keep runtime folders (migrations, templates) at the app root, not under src/.",
    glyph: "bundle",
  },
  aot: {
    value: "aot",
    title: "AOT",
    note: "Compiles a program file at build time; keep runtime folders (migrations, templates) at the app root, not under src/; some packages need Source.",
    badge: "Experimental",
    glyph: "aot",
  },
};

export const ARTIFACT_CHOICE_LIST: readonly ArtifactChoice[] =
  ARTIFACT_MODES.map((mode) => ARTIFACT_CHOICES[mode]);

export interface DeployModeChoice {
  value: DeployMode;
  title: string;
  note: string;
  badge?: string;
  glyph: ChoiceGlyphName;
}

export const DEPLOY_MODE_CHOICES: Record<DeployMode, DeployModeChoice> = {
  push: {
    value: "push",
    title: "On push",
    note: "A GitHub webhook queues a staging deploy when you push to the staging branch. Needs GitHub connected and a Cloudflare zone.",
    glyph: "push",
  },
  ci: {
    value: "ci",
    title: "From CI",
    note: "No webhook. Your CI calls the deploy API with a deploy token when it is ready. Needs neither GitHub nor a zone.",
    glyph: "ci",
  },
};

export const DEPLOY_MODE_CHOICE_LIST: readonly DeployModeChoice[] =
  DEPLOY_MODES.map((mode) => DEPLOY_MODE_CHOICES[mode]);

export interface FieldPreset {
  label: string;
  field: "entry" | "outputDirectory";
  value: string;
}

export function fieldPresets(shape: AppShape): readonly FieldPreset[] {
  if (shape === "static") {
    return [
      { label: "Vite · dist", field: "outputDirectory", value: "dist" },
      {
        label: "React Router · build/client",
        field: "outputDirectory",
        value: "build/client",
      },
    ];
  }
  if (shape === "bun") {
    return [
      {
        label: "Bun.serve · src/server.ts",
        field: "entry",
        value: "src/server.ts",
      },
    ];
  }
  return [];
}

export function shapeFields(shape: AppShape): {
  primary: ShapeField[];
  advanced: PathField[];
} {
  switch (shape) {
    case "static":
      return {
        primary: ["outputDirectory"],
        advanced: ["rootDirectory", "healthPath", "stagingBranch"],
      };
    case "bun":
      return {
        primary: ["entry"],
        advanced: [
          "rootDirectory",
          "outputDirectory",
          "healthPath",
          "stagingBranch",
        ],
      };
    case "nitro":
      return {
        primary: [],
        advanced: ["rootDirectory", "healthPath", "stagingBranch"],
      };
    case "start":
      return {
        primary: [],
        advanced: ["rootDirectory", "healthPath", "stagingBranch"],
      };
    default:
      return {
        primary: [],
        advanced: [
          "rootDirectory",
          "entry",
          "outputDirectory",
          "healthPath",
          "stagingBranch",
        ],
      };
  }
}

export function visibleFields(shape: AppShape): Set<PathField> {
  const fields = shapeFields(shape);
  const visible = new Set<PathField>();
  for (const field of [...fields.primary, ...fields.advanced]) {
    if (field !== "artifactMode") visible.add(field);
  }
  return visible;
}

export function draftFromApp(app: App): AppFormDraft {
  return {
    name: app.name,
    repoUrl: app.repoUrl,
    rootDirectory: app.rootDirectory ?? "",
    entry: app.entry ?? "",
    outputDirectory: app.outputDirectory ?? "",
    healthPath: app.healthPath,
    stagingBranch: app.stagingBranch,
    artifactMode: app.artifactMode,
    deployMode: app.deployMode,
  };
}

export function shapeFromApp(
  app: Pick<App, "entry" | "outputDirectory" | "startScript">,
): AppShape {
  if (app.startScript) return "start";
  if (app.entry !== null) return "bun";
  if (app.outputDirectory !== null) return "static";
  return "detect";
}

export function suggestAppName(repoUrl: string): string {
  const repo = parseGitHubRepoUrl(repoUrl);
  if (repo === null) return "";
  const slug = repo.repo
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return APP_NAME_RE.test(slug) ? slug : "";
}

export function fieldLabel(field: AppField): string {
  switch (field) {
    case "name":
      return "App name";
    case "repoUrl":
      return "Repo URL";
    case "rootDirectory":
      return "Root directory";
    case "entry":
      return "Entry file";
    case "outputDirectory":
      return "Build output";
    case "healthPath":
      return "Health path";
    case "stagingBranch":
      return "Staging branch";
    case "artifactMode":
      return "Artifact";
    case "deployMode":
      return "Deploys";
  }
}

export function fieldHint(
  field: AppField,
  shape: AppShape,
  deployMode: DeployMode = "push",
): string {
  switch (field) {
    case "name":
      return "Lowercase letters, digits and dashes. Used for folders and process names.";
    case "repoUrl":
      return "Deploys build from this repo, for push and CI alike. Public repos work without a token; connect GitHub for private repos.";
    case "rootDirectory":
      return "Optional folder inside the repo to build from.";
    case "entry":
      return "Optional. Leave empty to detect package.json, Nitro or a common entry.";
    case "outputDirectory":
      return shape === "static"
        ? "Required. Folder the build writes, like dist or build/client."
        : "Optional. Folder the build writes (dist, build/client); copied for PUBLIC_DIR.";
    case "healthPath":
      return "The path that must return 2xx before a deploy goes live.";
    case "stagingBranch":
      return deployMode === "ci"
        ? "Deploy tokens and manual deploys default to this branch."
        : "GitHub pushes to this branch deploy to staging.";
    case "artifactMode":
      return "Advanced for Bun server apps. Nitro and fullstack start-script apps run from Source.";
    case "deployMode":
      return "What queues staging deploys. Production still moves when you promote a staging release.";
  }
}

export interface AppFormCheck {
  mode: "create" | "update";
  takenNames?: ReadonlySet<string>;
}

export function validateAppForm(
  draft: AppFormDraft,
  shape: AppShape,
  check: AppFormCheck,
): Partial<Record<AppField, string>> {
  const errors: Partial<Record<AppField, string>> = {};
  const visible = visibleFields(shape);

  if (check.mode === "create") {
    const repoUrl = draft.repoUrl.trim();
    if (repoUrl === "") {
      errors.repoUrl = "Paste the GitHub repo URL.";
    } else if (parseGitHubRepoUrl(repoUrl) === null) {
      errors.repoUrl = "Use a GitHub URL like https://github.com/owner/repo.";
    }

    const name = draft.name.trim();
    if (name === "") {
      errors.name = "Give the app a name.";
    } else if (!APP_NAME_RE.test(name)) {
      errors.name =
        "Use 1–40 lowercase letters, digits or dashes, starting and ending with a letter or digit.";
    } else if (name === "hooks") {
      errors.name = "hooks is reserved for the deploy API hostname.";
    } else if (name === "bunstation") {
      errors.name = "bunstation is reserved for the dashboard hostname.";
    } else if (check.takenNames?.has(name) === true) {
      errors.name = `An app named '${name}' already exists.`;
    }
  }

  if (visible.has("outputDirectory")) {
    const output = draft.outputDirectory.trim();
    if (shape === "static" && output === "") {
      errors.outputDirectory =
        "Add the folder the build writes, like dist or build/client.";
    } else if (relativePathProblem(output) !== null) {
      errors.outputDirectory = "Use a folder inside the repo, like dist.";
    }
  }

  if (visible.has("entry")) {
    if (relativePathProblem(draft.entry) !== null) {
      errors.entry = "Use a file path inside the repo, like src/index.ts.";
    }
  }

  if (visible.has("rootDirectory")) {
    if (relativePathProblem(draft.rootDirectory) !== null) {
      errors.rootDirectory = "Use a folder inside the repo, like apps/api.";
    }
  }

  if (visible.has("healthPath")) {
    const healthPath = draft.healthPath.trim();
    if (healthPath !== "") {
      if (!healthPath.startsWith("/")) {
        errors.healthPath = "Start the path with /, like /health.";
      } else if (/\s/.test(healthPath) || healthPath.length > 200) {
        errors.healthPath = "Use a path without spaces, up to 200 characters.";
      }
    }
  }

  if (visible.has("stagingBranch")) {
    const branch = draft.stagingBranch.trim();
    if (
      branch !== "" &&
      (branch.length > 200 || !BRANCH_RE.test(branch) || branch.includes(".."))
    ) {
      errors.stagingBranch =
        "Use a plain git branch name, like main or develop.";
    }
  }

  return errors;
}

export function buildCreateInput(
  draft: AppFormDraft,
  shape: AppShape,
): CreateAppInput {
  const visible = visibleFields(shape);
  return {
    name: draft.name.trim(),
    repoUrl: parseGitHubRepoUrl(draft.repoUrl)?.url ?? draft.repoUrl.trim(),
    rootDirectory: visible.has("rootDirectory")
      ? emptyToNull(draft.rootDirectory)
      : null,
    entry: visible.has("entry") ? emptyToNull(draft.entry) : null,
    outputDirectory: visible.has("outputDirectory")
      ? emptyToNull(draft.outputDirectory)
      : null,
    healthPath: normalizeHealthPath(draft.healthPath),
    stagingBranch: normalizeBranch(draft.stagingBranch),
    artifactMode: shape === "bun" ? draft.artifactMode : "source",
    deployMode: draft.deployMode,
    startScript: shape === "start",
  };
}

export function buildUpdateInput(
  draft: AppFormDraft,
  shape: AppShape,
): UpdateAppInput {
  const visible = visibleFields(shape);
  return {
    rootDirectory: visible.has("rootDirectory")
      ? emptyToNull(draft.rootDirectory)
      : null,
    entry: visible.has("entry") ? emptyToNull(draft.entry) : null,
    outputDirectory: visible.has("outputDirectory")
      ? emptyToNull(draft.outputDirectory)
      : null,
    healthPath: normalizeHealthPath(draft.healthPath),
    stagingBranch: normalizeBranch(draft.stagingBranch),
    artifactMode: shape === "bun" ? draft.artifactMode : "source",
    deployMode: draft.deployMode,
    startScript: shape === "start",
  };
}

export function advancedSummary(shape: AppShape, draft: AppFormDraft): string {
  const parts = shapeFields(shape).advanced.map(
    (field) => `${shortLabel(field)}: ${fieldValue(field, draft)}`,
  );
  if (shape === "bun") {
    parts.push(`Artifact: ${ARTIFACT_CHOICES[draft.artifactMode].title}`);
  }
  return parts.join(" · ");
}

export function isAdvancedDefault(
  shape: AppShape,
  draft: AppFormDraft,
): boolean {
  if (shape === "bun" && draft.artifactMode !== "source") return false;
  for (const field of shapeFields(shape).advanced) {
    if (field === "healthPath") {
      if (normalizeHealthPath(draft.healthPath) !== "/") return false;
    } else if (field === "stagingBranch") {
      if (normalizeBranch(draft.stagingBranch) !== "main") return false;
    } else if (draft[field].trim() !== "") {
      return false;
    }
  }
  return true;
}

/**
 * Normalizes hidden shape fields so a shape change never submits a stale
 * entry, output folder or artifact mode from the previous shape.
 */
export function shapeDraft(
  draft: AppFormDraft,
  previous: AppShape,
  next: AppShape,
): AppFormDraft {
  if (next === "bun") {
    return {
      ...draft,
      artifactMode: previous === "bun" ? draft.artifactMode : "source",
    };
  }
  if (next === "static") {
    return {
      ...draft,
      entry: "",
      outputDirectory: previous === "static" ? draft.outputDirectory : "",
      artifactMode: "source",
    };
  }
  return { ...draft, entry: "", outputDirectory: "", artifactMode: "source" };
}

export function planSummary(draft: AppFormDraft, shape: AppShape): string {
  return buildSummary(
    draft,
    shape,
    artifactNote(shape === "bun" ? draft.artifactMode : "source"),
  );
}

function buildSummary(
  draft: AppFormDraft,
  shape: AppShape,
  artifact: string,
): string {
  const entry = draft.entry.trim();
  const output = draft.outputDirectory.trim();

  if (shape === "static") {
    return output === ""
      ? "Add the build output folder (dist, build/client). The agent serves it with an index.html fallback — no process to start."
      : `We'll copy ${output} into the release and serve it from the agent with an index.html fallback — no process to start.`;
  }
  if (shape === "nitro") {
    return "We'll run .output/server/index.mjs with the shared Bun runtime from Source (includes Vite+Nitro builds).";
  }
  if (shape === "start") {
    return "After bun run build we'll run the package start script with bun --bun run start from Source.";
  }
  if (shape === "bun") {
    if (entry !== "") {
      return `After bun run build we'll run ${entry} with the shared Bun runtime. ${artifact}`;
    }
    if (output !== "") {
      return `After bun run build we'll use a Nitro .output or a Bun entry if there is one; otherwise ${output} is served as a static site. ${artifact}`;
    }
    return `After bun run build we'll detect a Nitro .output or a Bun entry and run it with the shared Bun runtime. ${artifact}`;
  }

  if (entry !== "") {
    return `After bun run build we'll run ${entry} with the shared Bun runtime${
      output !== "" ? `, copying ${output} for PUBLIC_DIR` : ""
    }. ${artifact}`;
  }
  if (output !== "") {
    return `After bun run build we'll use a Nitro .output or a Bun entry if there is one; otherwise ${output} is served from the agent as a static site. ${artifact}`;
  }
  return `After bun run build we'll detect a Nitro .output, a server build/start script, a static folder (dist or build/client), or a Bun entry. ${artifact}`;
}

export function appFormError(caught: unknown): {
  field: AppField | null;
  message: string;
} {
  if (caught instanceof ApiError) {
    const field = fieldForCode(caught.code);
    if (field !== null) return { field, message: caught.message };
    return { field: null, message: caught.message };
  }
  return { field: null, message: errorMessage(caught) };
}

function fieldForCode(code: string): AppField | null {
  switch (code) {
    case "INVALID_APP_NAME":
    case "APP_NAME_RESERVED":
    case "APP_EXISTS":
      return "name";
    case "INVALID_REPO_URL":
      return "repoUrl";
    case "INVALID_ROOT_DIRECTORY":
      return "rootDirectory";
    case "INVALID_ENTRY":
      return "entry";
    case "INVALID_OUTPUT_DIRECTORY":
      return "outputDirectory";
    case "INVALID_HEALTH_PATH":
      return "healthPath";
    case "INVALID_STAGING_BRANCH":
      return "stagingBranch";
    case "INVALID_ARTIFACT_MODE":
      return "artifactMode";
    case "INVALID_DEPLOY_MODE":
      return "deployMode";
    default:
      return null;
  }
}

function relativePathProblem(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.replace(/\\/g, "/").startsWith("/")) return "absolute";
  const parts = trimmed
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part.length > 0 && part !== ".");
  return parts.includes("..") ? "parent" : null;
}

function emptyToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function normalizeHealthPath(value: string): string {
  const trimmed = value.trim();
  return trimmed === "" ? "/" : trimmed;
}

function normalizeBranch(value: string): string {
  const trimmed = value.trim();
  return trimmed === "" ? "main" : trimmed;
}

function shortLabel(field: PathField): string {
  switch (field) {
    case "rootDirectory":
      return "Root";
    case "entry":
      return "Entry";
    case "outputDirectory":
      return "Output";
    case "healthPath":
      return "Health";
    case "stagingBranch":
      return "Branch";
  }
}

function fieldValue(field: PathField, draft: AppFormDraft): string {
  switch (field) {
    case "rootDirectory":
      return draft.rootDirectory.trim() === ""
        ? "repo root"
        : draft.rootDirectory.trim();
    case "entry":
      return draft.entry.trim() === "" ? "detect" : draft.entry.trim();
    case "outputDirectory":
      return draft.outputDirectory.trim() === ""
        ? "detect"
        : draft.outputDirectory.trim();
    case "healthPath":
      return normalizeHealthPath(draft.healthPath);
    case "stagingBranch":
      return normalizeBranch(draft.stagingBranch);
  }
}

function artifactNote(mode: ArtifactMode): string {
  switch (mode) {
    case "source":
      return "Artifact Source: the build tree runs with the shared Bun.";
    case "bundle":
      return "Artifact Bundle: one app.js is built instead; top-level app folders are copied.";
    case "aot":
      return "Artifact AOT: a program file is compiled instead (experimental); top-level app folders are copied.";
  }
}
