import { describe, expect, test } from "bun:test";
import { diagnoseDeploymentFailure } from "../src/deploy/failure-hints.ts";

describe("deploy failure hints", () => {
  test("turns common failures into actionable hints", () => {
    expect(
      diagnoseDeploymentFailure(
        [
          "Error: EROFS: read-only file system, mkdir '/var/lib/bunstation/apps/app/releases/1/app/data'",
        ],
        "Health check failed",
      ),
    ).toEqual([
      "The app writes beside its code in the read-only release. Write to DATA_DIR, or keep it in data/ beside the code, which maps to DATA_DIR.",
    ]);
    expect(
      diagnoseDeploymentFailure(
        [],
        "You are using the default secret. Please set BETTER_AUTH_SECRET",
      ),
    ).toEqual([
      "Set BETTER_AUTH_SECRET in Env vars (use Generate for a random secret).",
    ]);
    expect(
      diagnoseDeploymentFailure([], "Error: Invalid origin header"),
    ).toEqual([
      "Set BETTER_AUTH_URL in Env vars to this environment's public URL.",
    ]);
    expect(
      diagnoseDeploymentFailure(["all good"], "Health check failed"),
    ).toEqual([]);
    expect(
      diagnoseDeploymentFailure(
        [
          "env template: .env.example suggests BETTER_AUTH_SECRET, BETTER_AUTH_URL",
          "env check: missing BETTER_AUTH_SECRET, BETTER_AUTH_URL on staging",
        ],
        "Health check failed",
      ),
    ).toEqual([]);
  });

  test("explains missing migrations differently for source and bundled releases", () => {
    expect(
      diagnoseDeploymentFailure(
        [],
        "error: Can't find meta/_journal.json file",
      ),
    ).toEqual([
      "The migrations folder wasn't found. Resolve runtime app files from import.meta.dir, and write runtime files to DATA_DIR.",
    ]);
    expect(
      diagnoseDeploymentFailure(
        [],
        "error: Can't find meta/_journal.json file",
        "bundle",
      ),
    ).toEqual([
      "The migrations folder wasn't found. Bundle and AOT releases copy top-level app folders only: keep migrations folders at the app root, not under src/, and write runtime files to DATA_DIR.",
    ]);
  });
});
