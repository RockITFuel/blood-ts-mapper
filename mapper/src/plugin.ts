import { readFileSync } from "node:fs";

import type { BunPlugin } from "bun";
import type { Plugin } from "vite";

import { emitModule } from "./emit.ts";
import { extractContract } from "./extract.ts";
import { packageFiles, packageRoot } from "./sources.ts";

/** The module for one `.blood` file. Any diagnostic of the package stops the build. */
const load = (file: string) => {
  const root = packageRoot(file);
  const contract = extractContract(root, { path: file, text: readFileSync(file, "utf8") });
  const [first] = contract.diagnostics;

  if (first !== undefined) {
    const { line, column } = first.span;
    const path = contract.files[first.span.file];

    throw new Error(`${path}:${line}:${column}: ${first.message}`);
  }

  return { code: emitModule(contract, file), files: packageFiles(root) };
};

/** `import { SomeApi } from "./some_api.blood"` in Vite, in development and in a build. */
export const bloodVite = (): Plugin => ({
  name: "blood-contract",
  load(id) {
    const [file = id] = id.split("?");

    if (!file.endsWith(".blood")) return null;
    const { code, files } = load(file);

    // The module also depends on the other files of the package.
    for (const path of files) this.addWatchFile(path);

    return { code, map: null };
  },
});

/** The same import for `bun build`, `bun run` and `bun test`. */
export const bloodBun: BunPlugin = {
  name: "blood-contract",
  setup(build) {
    build.onLoad({ filter: /\.blood$/u }, ({ path }) => ({
      contents: load(path).code,
      loader: "js",
    }));
  },
};
