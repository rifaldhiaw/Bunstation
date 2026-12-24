import { describe, expect, test } from "bun:test";
import { ApiError } from "../../ui/src/lib/api.ts";
import {
  APP_FORM_DEFAULTS,
  ARTIFACT_CHOICES,
  DEPLOY_MODE_CHOICE_LIST,
  SHAPE_CHOICES,
  advancedSummary,
  appFormError,
  buildCreateInput,
  buildUpdateInput,
  draftFromApp,
  fieldHint,
  fieldPresets,
  isAdvancedDefault,
  planSummary,
  shapeDraft,
  shapeFields,
  shapeFromApp,
  suggestAppName,
  validateAppForm,
  type AppFormDraft,
} from "../../ui/src/lib/app-form.ts";

const base: AppFormDraft = {
  ...APP_FORM_DEFAULTS,
  name: "api",
  repoUrl: "https://github.com/acme/api.git",
};

describe("app form", () => {
  test("suggests an app name from the GitHub repo URL", () => {
    expect(suggestAppName("https://github.com/acme/notes")).toBe("notes");
    expect(suggestAppName("https://github.com/acme/My_Notes.git")).toBe(
      "my-notes",
    );
    expect(suggestAppName("https://example.com/acme/notes")).toBe("");
  });

  test("maps the app shape to its fields and presets", () => {
    expect(shapeFields("static")).toEqual({
      primary: ["outputDirectory"],
      advanced: ["rootDirectory", "healthPath", "stagingBranch"],
    });
    expect(shapeFields("bun")).toEqual({
      primary: ["entry"],
      advanced: [
        "rootDirectory",
        "outputDirectory",
        "healthPath",
        "stagingBranch",
      ],
    });
    expect(shapeFields("nitro")).toEqual({
      primary: [],
      advanced: ["rootDirectory", "healthPath", "stagingBranch"],
    });
    expect(shapeFields("start")).toEqual({
      primary: [],
      advanced: ["rootDirectory", "healthPath", "stagingBranch"],
    });
    expect(shapeFields("detect").advanced).toContain("entry");
    expect(fieldPresets("static")).toEqual([
      { label: "Vite · dist", field: "outputDirectory", value: "dist" },
      {
        label: "React Router · build/client",
        field: "outputDirectory",
        value: "build/client",
      },
    ]);
    expect(fieldPresets("bun")[0]?.value).toBe("src/server.ts");
    expect(fieldPresets("nitro")).toEqual([]);
    expect(
      shapeFromApp({
        entry: "src/index.ts",
        outputDirectory: null,
        startScript: false,
      }),
    ).toBe("bun");
    expect(
      shapeFromApp({
        entry: null,
        outputDirectory: "dist",
        startScript: false,
      }),
    ).toBe("static");
    expect(
      shapeFromApp({
        entry: null,
        outputDirectory: null,
        startScript: false,
      }),
    ).toBe("detect");
    expect(
      shapeFromApp({
        entry: null,
        outputDirectory: null,
        startScript: true,
      }),
    ).toBe("start");
    expect(SHAPE_CHOICES.map((choice) => choice.title)).toEqual([
      "Static site",
      "Bun server",
      "Nitro",
      "Fullstack server",
      "Decide after build",
    ]);
  });

  test("validates create input with field messages", () => {
    const errors = validateAppForm(
      { ...APP_FORM_DEFAULTS, name: "", repoUrl: "not a repo" },
      "detect",
      { mode: "create", takenNames: new Set() },
    );
    expect(errors.name).toBe("Give the app a name.");
    expect(errors.repoUrl).toBe(
      "Use a GitHub URL like https://github.com/owner/repo.",
    );

    const taken = validateAppForm(base, "detect", {
      mode: "create",
      takenNames: new Set(["api"]),
    });
    expect(taken.name).toBe("An app named 'api' already exists.");
    expect(
      validateAppForm({ ...base, name: "hooks" }, "detect", {
        mode: "create",
      }).name,
    ).toBe("hooks is reserved for the deploy API hostname.");
    expect(
      validateAppForm({ ...base, name: "bunstation" }, "detect", {
        mode: "create",
      }).name,
    ).toBe("bunstation is reserved for the dashboard hostname.");
    expect(
      validateAppForm({ ...base, name: "API" }, "detect", { mode: "create" })
        .name,
    ).toContain("lowercase letters");

    const paths = validateAppForm(
      {
        ...base,
        rootDirectory: "/abs",
        entry: "../server.ts",
        outputDirectory: "dist/../api",
        healthPath: "health",
        stagingBranch: "feat branch",
      },
      "detect",
      { mode: "create" },
    );
    expect(paths.rootDirectory).toContain("inside the repo");
    expect(paths.entry).toContain("inside the repo");
    expect(paths.outputDirectory).toContain("inside the repo");
    expect(paths.healthPath).toContain("Start the path with /");
    expect(paths.stagingBranch).toContain("plain git branch name");

    const staticMissing = validateAppForm(base, "static", { mode: "create" });
    expect(staticMissing.outputDirectory).toContain("Add the folder");
    expect(staticMissing.entry).toBeUndefined();
    expect(
      validateAppForm(
        { ...base, outputDirectory: "dist", healthPath: "/health" },
        "static",
        { mode: "create" },
      ),
    ).toEqual({});
  });

  test("builds create and update inputs for the chosen shape", () => {
    expect(
      buildCreateInput(
        {
          ...base,
          name: " api ",
          repoUrl: "https://github.com/acme/api/",
          rootDirectory: " apps/api ",
          entry: "src/index.ts",
          outputDirectory: "dist",
          healthPath: "",
          stagingBranch: "",
          artifactMode: "bundle",
        },
        "static",
      ),
    ).toEqual({
      name: "api",
      repoUrl: "https://github.com/acme/api",
      rootDirectory: "apps/api",
      entry: null,
      outputDirectory: "dist",
      healthPath: "/",
      stagingBranch: "main",
      artifactMode: "source",
      deployMode: "push",
      startScript: false,
    });

    expect(
      buildCreateInput(
        { ...base, entry: "src/index.ts", artifactMode: "bundle" },
        "bun",
      ),
    ).toMatchObject({
      entry: "src/index.ts",
      artifactMode: "bundle",
      startScript: false,
    });
    expect(buildCreateInput(base, "start")).toMatchObject({
      entry: null,
      outputDirectory: null,
      artifactMode: "source",
      startScript: true,
    });
    expect(
      buildCreateInput({ ...base, deployMode: "ci" }, "detect"),
    ).toMatchObject({ deployMode: "ci" });
    expect(
      buildCreateInput(
        { ...base, entry: "src/index.ts", outputDirectory: "dist" },
        "nitro",
      ),
    ).toMatchObject({
      entry: null,
      outputDirectory: null,
      artifactMode: "source",
    });
    expect(
      buildUpdateInput(
        { ...base, entry: "src/index.ts", outputDirectory: "dist" },
        "nitro",
      ),
    ).toEqual({
      rootDirectory: null,
      entry: null,
      outputDirectory: null,
      healthPath: "/",
      stagingBranch: "main",
      artifactMode: "source",
      deployMode: "push",
      startScript: false,
    });
    expect(
      buildUpdateInput({ ...base, deployMode: "ci" }, "static"),
    ).toMatchObject({ deployMode: "ci" });

    const draft = draftFromApp({
      id: "app-1",
      name: "notes",
      repoUrl: "https://github.com/acme/notes",
      rootDirectory: null,
      entry: null,
      outputDirectory: "dist",
      healthPath: "/health",
      stagingBranch: "main",
      artifactMode: "aot",
      deployMode: "push",
      startScript: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(draft).toMatchObject({
      name: "notes",
      outputDirectory: "dist",
      artifactMode: "aot",
      deployMode: "push",
    });
  });

  test("summarises the plan and advanced defaults", () => {
    expect(planSummary(APP_FORM_DEFAULTS, "static")).toContain(
      "Add the build output folder",
    );
    expect(
      planSummary({ ...base, outputDirectory: "dist" }, "static"),
    ).toContain("no process to start");
    expect(planSummary(base, "nitro")).toContain(
      "run .output/server/index.mjs",
    );
    expect(planSummary(base, "start")).toContain("bun --bun run start");
    expect(planSummary({ ...base, entry: "src/index.ts" }, "bun")).toContain(
      "run src/index.ts with the shared Bun runtime",
    );
    expect(
      planSummary(
        { ...base, outputDirectory: "dist", artifactMode: "aot" },
        "detect",
      ),
    ).toContain("served from the agent as a static site");
    expect(planSummary(APP_FORM_DEFAULTS, "detect")).toContain(
      "detect a Nitro .output",
    );

    expect(isAdvancedDefault("detect", APP_FORM_DEFAULTS)).toBe(true);
    expect(
      isAdvancedDefault("detect", { ...base, healthPath: "/health" }),
    ).toBe(false);
    expect(
      isAdvancedDefault("detect", { ...base, stagingBranch: "develop" }),
    ).toBe(false);
    expect(
      isAdvancedDefault("static", { ...base, outputDirectory: "dist" }),
    ).toBe(true);
    expect(advancedSummary("static", APP_FORM_DEFAULTS)).toBe(
      "Root: repo root · Health: / · Branch: main",
    );
    expect(
      advancedSummary("bun", { ...base, artifactMode: "bundle" }),
    ).toContain("Artifact: Bundle");
    expect(isAdvancedDefault("bun", { ...base, artifactMode: "bundle" })).toBe(
      false,
    );
    expect(fieldHint("artifactMode", "bun")).toContain(
      "Advanced for Bun server apps",
    );
    expect(fieldHint("stagingBranch", "bun")).toContain("GitHub pushes");
    expect(fieldHint("stagingBranch", "bun", "ci")).toContain("Deploy tokens");
    expect(DEPLOY_MODE_CHOICE_LIST.map((choice) => choice.title)).toEqual([
      "On push",
      "From CI",
    ]);
    expect(SHAPE_CHOICES.map((choice) => choice.glyph)).toEqual([
      "static",
      "bun",
      "nitro",
      "bun",
      "detect",
    ]);
    expect(
      shapeDraft(
        {
          ...base,
          entry: "src/index.ts",
          outputDirectory: "dist",
          artifactMode: "bundle",
        },
        "bun",
        "nitro",
      ),
    ).toMatchObject({
      entry: "",
      outputDirectory: "",
      artifactMode: "source",
    });
    expect(
      shapeDraft(
        { ...base, entry: "src/index.ts", artifactMode: "bundle" },
        "bun",
        "static",
      ),
    ).toMatchObject({ entry: "", outputDirectory: "", artifactMode: "source" });
    expect(DEPLOY_MODE_CHOICE_LIST.map((choice) => choice.glyph)).toEqual([
      "push",
      "ci",
    ]);
    expect(ARTIFACT_CHOICES.source.glyph).toBe("source");
  });

  test("maps API errors back to their field", () => {
    expect(
      appFormError(new ApiError("bad folder", 400, "INVALID_OUTPUT_DIRECTORY")),
    ).toEqual({ field: "outputDirectory", message: "bad folder" });
    expect(appFormError(new ApiError("taken", 409, "APP_EXISTS"))).toEqual({
      field: "name",
      message: "taken",
    });
    expect(
      appFormError(new ApiError("mode", 400, "INVALID_ARTIFACT_MODE")),
    ).toEqual({ field: "artifactMode", message: "mode" });
    expect(
      appFormError(new ApiError("deploys", 400, "INVALID_DEPLOY_MODE")),
    ).toEqual({ field: "deployMode", message: "deploys" });
    expect(appFormError(new ApiError("other", 500, "INTERNAL_ERROR"))).toEqual({
      field: null,
      message: "other",
    });
    expect(appFormError(new Error("offline"))).toEqual({
      field: null,
      message: "offline",
    });
  });
});
