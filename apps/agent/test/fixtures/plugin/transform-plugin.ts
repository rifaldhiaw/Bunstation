import type { BunPlugin } from "bun";

const plugin: BunPlugin = {
  name: "marker-css",
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, async (args) => {
      const text = await Bun.file(args.path).text();
      return {
        contents: text.replace("@plugin-marker", ".plugin-ran { color: red; }"),
        loader: "css",
      };
    });
  },
};

export default plugin;
