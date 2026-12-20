import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = join(import.meta.dir, ".output");
mkdirSync(join(out, "server"), { recursive: true });
mkdirSync(join(out, "public", "assets"), { recursive: true });
cpSync(join(import.meta.dir, "server.mjs"), join(out, "server", "index.mjs"));
writeFileSync(
  join(out, "public", "index.html"),
  '<!doctype html><title>nitro fixture</title><script type="module" src="/assets/app.js"></script>\n',
);
writeFileSync(
  join(out, "public", "assets", "app.js"),
  "console.log('nitro fixture asset');\n",
);
console.log("built .output/");
