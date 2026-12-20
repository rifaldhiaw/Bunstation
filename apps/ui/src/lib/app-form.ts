import {
  ARTIFACT_MODES,
  parseGitHubRepoUrl,
  type App,
  type ArtifactMode,
  type CreateAppInput,
  type UpdateAppInput,
} from "@bunstation/shared";
import { ApiError } from "./api.ts";
import { errorMessage } from "./format.ts";

export type AppShape = "static" | "bun" | "nitro" | "detect";

export type PathField =
  | "rootDirectory"
  | "entry"
  | "outputDirectory"
  | "healthPath"
  | "stagingBranch";

export type AppField = "name" | "repoUrl" | "artifactMode" | PathField;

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
};

const APP_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

export interface ShapeChoice {
  value: AppShape;
  title: string;
  note: string;
  badge?: string;
}

export const SHAPE_CHOICES: readonly ShapeChoice[] = [
  {
    value: "static",
    title: "Static site",
    note: "Vite, React Router or any built folder. The agent serves it with an index.html fallback — no process to start.",
    badge: "No process",
  },
  {
    value: "bun",
    title: "Bun server",
    note: "Bun.serve or any Bun entry, run with the shared Bun runtime.",
    badge: "Shared runtime",
  },
  {
    value: "nitro",
    title: "Nitro",
    note: "A Nitro build; .output/server/index.mjs is detected and run.",
  },
  {
    value: "detect",
    title: "Detect it",
    note: "Detect after bun run build: a Nitro .output, an output folder or a Bun entry.",
  },
];

export interface ArtifactChoice {
  value: ArtifactMode;
  title: string;
  note: string;
  badge?: string;
}

export const ARTIFACT_CHOICES: Record<ArtifactMode, ArtifactChoice> = {
  source: {
    value: "source",
    title: "Source",
    note: "Runs your built tree with the shared Bun. Native modules and files beside the code work.",
    badge: "Recommended",
  },
  bundle: {
    value: "bundle",
    title: "Bundle",
    note: "Builds one minified app.js; needs a build that survives bundling.",
  },
  aot: {
    value: "aot",
    title: "AOT",
    note: "Compiles a program file at build time; some packages need Source.",
    badge: "Experimental",
  },
};

export const ARTIFACT_CHOICE_LIST: readonly ArtifactChoice[] =
  ARTIFACT_MODES.map((mode) => ARTIFACT_CHOICES[mode]);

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
        primary: ["entry", "artifactMode"],
        advanced: [
          "rootDirectory",
          "outputDirectory",
          "healthPath",
          "stagingBranch",
        ],
      };
    case "nitro":
      return {
        primary: ["artifactMode"],
        advanced: ["rootDirectory", "healthPath", "stagingBranch"],
      };
    default:
      return {
        primary: ["artifactMode"],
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
  };
}

export function shapeFromApp(
  app: Pick<App, "entry" | "outputDirectory">,
): AppShape {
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
  }
}

export function fieldHint(field: AppField, shape: AppShape): string {
  switch (field) {
    case "name":
      return "Lowercase letters, digits and dashes. Used for folders and process names.";
    case "repoUrl":
      return "Public repos work without a token. Connect GitHub for private repos and webhooks.";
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
      return "GitHub pushes to this branch deploy to staging.";
    case "artifactMode":
      return "Applies to Bun servers and Nitro. Static sites ignore it.";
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
    const name = draft.name.trim();
    if (name === "") {
      errors.name = "Give the app a name.";
    } else if (!APP_NAME_RE.test(name)) {
      errors.name =
        "Use 1–40 lowercase letters, digits or dashes, starting and ending with a letter or digit.";
    } else if (name === "hooks") {
      errors.name = "hooks is reserved for the deploy API hostname.";
    } else if (check.takenNames?.has(name) === true) {
      errors.name = `An app named '${name}' already exists.`;
    }

    const repoUrl = draft.repoUrl.trim();
    if (repoUrl === "") {
      errors.repoUrl = "Paste the GitHub repo URL.";
    } else if (parseGitHubRepoUrl(repoUrl) === null) {
      errors.repoUrl = "Use a GitHub URL like https://github.com/owner/repo.";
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
    artifactMode: shape === "static" ? "source" : draft.artifactMode,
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
    artifactMode: shape === "static" ? "source" : draft.artifactMode,
  };
}

export function advancedSummary(shape: AppShape, draft: AppFormDraft): string {
  return shapeFields(shape)
    .advanced.map(
      (field) => `${shortLabel(field)}: ${fieldValue(field, draft)}`,
    )
    .join(" · ");
}

export function isAdvancedDefault(
  shape: AppShape,
  draft: AppFormDraft,
): boolean {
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

export function planSummary(draft: AppFormDraft, shape: AppShape): string {
  const entry = draft.entry.trim();
  const output = draft.outputDirectory.trim();
  const artifact = artifactNote(draft.artifactMode);

  if (shape === "static") {
    return output === ""
      ? "Add the build output folder (dist, build/client). The agent serves it with an index.html fallback — no process to start."
      : `We'll copy ${output} into the release and serve it from the agent with an index.html fallback — no process to start.`;
  }
  if (shape === "nitro") {
    return `We'll detect .output/server/index.mjs after bun run build and run it with the shared Bun runtime. ${artifact}`;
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
  return `After bun run build we'll detect a Nitro .output, an output folder or a Bun entry and run or serve it. ${artifact}`;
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
      return "Artifact Bundle: one app.js is built instead.";
    case "aot":
      return "Artifact AOT: a program file is compiled instead (experimental).";
  }
}
