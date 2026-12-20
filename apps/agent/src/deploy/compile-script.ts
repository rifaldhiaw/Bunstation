/**
 * Source of the compile step for every app release. It is written into the
 * build workspace and run with the build runtime: it loads the app's
 * `[serve.static] plugins` from `bunfig.toml` (which the `bun compile` CLI
 * does not apply, so Tailwind CSS and other HTML import transforms would
 * otherwise ship raw sources) and compiles the entry with `Bun.build` into an
 * AOT program file.
 */
export const COMPILE_SCRIPT_SOURCE = `import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const [entry, outfile, ...assets] = process.argv.slice(2);
if (entry === undefined || outfile === undefined) {
  console.error("usage: bunstation-compile <entry> <outfile> [asset ...]");
  process.exit(2);
}

const root = process.cwd();
const plugins = await loadPlugins(join(root, "bunfig.toml"), root);

const result = await Bun.build({
  entrypoints: [entry],
  compile: { outfile: outfile, aot: true, runtime: false, assets: assets },
  plugins: plugins,
  target: "bun",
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
  if (!Array.isArray(configured)) return [];
  const plugins = [];
  for (const specifier of configured) {
    if (typeof specifier !== "string" || specifier === "") continue;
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
      throw new Error(specifier + " from bunfig.toml is not a Bun plugin");
    }
    plugins.push(plugin);
    console.log("using bunfig plugin: " + specifier);
  }
  return plugins;
}

function pluginFrom(module) {
  for (const candidate of [module?.default, module]) {
    if (
      candidate !== null &&
      typeof candidate === "object" &&
      typeof candidate.setup === "function"
    ) {
      return candidate;
    }
  }
  if (module !== null && typeof module === "object") {
    for (const value of Object.values(module)) {
      if (
        value !== null &&
        typeof value === "object" &&
        typeof value.setup === "function"
      ) {
        return value;
      }
    }
  }
  return null;
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}
`;
