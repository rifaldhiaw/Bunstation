import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = join(import.meta.dir, "dist");
mkdirSync(join(out, "assets"), { recursive: true });
writeFileSync(
  join(out, "index.html"),
  '<!doctype html><title>static site fixture</title><script type="module" src="/assets/app.js"></script>\n',
);
writeFileSync(
  join(out, "assets", "app.js"),
  "console.log('bunstation static fixture');\n",
);
console.log("built dist/");
