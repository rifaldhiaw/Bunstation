/**
 * Source of the artifact build step for apps that opt into `bundle` or `aot`.
 * It is written into the build workspace and run with the build runtime: it
 * loads the app's `[serve.static] plugins` from `bunfig.toml` (the bundler
 * API does not read them from bunfig, so Tailwind CSS and other HTML import
 * transforms would otherwise ship raw sources) and either bundles the entry
 * into one `app.js` or compiles it into an AOT program file.
 */
export const ARTIFACT_SCRIPT_SOURCE = `import { existsSync, renameSync } from "node:fs";
import { join, parse, resolve } from "node:path";

const [mode, entry, releaseDir, outfile, ...assets] = process.argv.slice(2);
if (
  mode === undefined ||
  entry === undefined ||
  releaseDir === undefined ||
  outfile === undefined
) {
  console.error(
    "usage: bunstation-artifact <bundle|aot> <entry> <releaseDir> <outfile> [asset ...]",
  );
  process.exit(2);
}

const root = process.cwd();
const plugins = await loadPlugins(join(root, "bunfig.toml"), root);

const result =
  mode === "aot"
    ? await Bun.build({
        entrypoints: [entry],
        compile: {
          outfile: outfile,
          aot: true,
          runtime: false,
          assets: assets,
        },
        plugins: plugins,
        target: "bun",
      })
    : await Bun.build({
        entrypoints: [entry],
        outdir: releaseDir,
        naming: "app-[name]-[hash].[ext]",
        // Match Bun's runtime and AOT HTML output: root-absolute asset URLs.
        // Relative ones break HTML routes mounted under a subpath (SPA routes
        // like /app/*  would resolve the chunk under /app/chunk-…).
        publicPath: "/",
        plugins: plugins,
        target: "bun",
        minify: true,
        metafile: true,
      });

for (const log of result.logs) {
  const position = log.position;
  const where =
    position === null || position === undefined
      ? ""
      : " at " + position.file + ":" + position.line + ":" + position.column;
  console.log(log.level + ": " + log.message + where);
}

if (!result.success) process.exit(1);

if (mode !== "aot") {
  const ext = parse(outfile).ext;
  const target = resolve(root, entry);
  const meta = result.metafile;
  // The metafile names the output's entryPoint, so the server entry is picked
  // even when an HTML page emits another entry with the same basename.
  const match =
    meta === undefined
      ? undefined
      : Object.entries(meta.outputs).find(
          ([path, output]) =>
            parse(path).ext === ext &&
            output.entryPoint !== undefined &&
            resolve(root, output.entryPoint) === target,
        );
  const built = match === undefined ? undefined : resolve(releaseDir, match[0]);
  if (built === undefined || !existsSync(built)) {
    console.error("bundle output for " + entry + " was not written");
    process.exit(1);
  }
  renameSync(built, outfile);
}

async function loadPlugins(bunfigPath, root) {
  if (!existsSync(bunfigPath)) return [];
  let config;
  try {
    const module = await import(bunfigPath);
    config = module.default ?? module;
  } catch (error) {
    throw new Error("could not load bunfig.toml: " + message(error));
  }
  const configured = config?.serve?.static?.plugins;
  if (configured === undefined) return [];
  if (!Array.isArray(configured)) {
    throw new Error("serve.static.plugins in bunfig.toml must be an array");
  }
  const plugins = [];
  for (const specifier of configured) {
    if (typeof specifier !== "string" || specifier.trim() === "") {
      throw new Error(
        "serve.static.plugins in bunfig.toml must list plugin specifiers",
      );
    }
    let path;
    try {
      path =
        specifier.startsWith(".")
          ? resolve(root, specifier)
          : Bun.resolveSync(specifier, root);
    } catch (error) {
      throw new Error(
        "plugin " +
          specifier +
          " from bunfig.toml was not found: " +
          message(error),
      );
    }
    if (!existsSync(path)) {
      throw new Error(
        "plugin " + specifier + " from bunfig.toml was not found at " + path,
      );
    }
    const module = await import(path);
    const plugin = pluginFrom(module);
    if (plugin === null) {
      throw new Error(
        specifier +
          " from bunfig.toml is not a Bun plugin (expected a default export with setup)",
      );
    }
    plugins.push(plugin);
    console.log("using bunfig plugin: " + specifier);
  }
  return plugins;
}

function pluginFrom(module) {
  const candidate =
    module !== null && typeof module === "object"
      ? (module.default ?? module)
      : null;
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    typeof candidate.setup === "function"
  ) {
    return candidate;
  }
  return null;
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}
`;
