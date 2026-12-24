import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type Contract, parseContract } from "./ir.ts";

/** The native program built from `extractor/`. */
export const EXTRACTOR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../out/blood-contract",
);

/** The folder of the nearest `package.blood`: a Blood type may stand in any file of its package. */
export const packageRoot = (file: string): string => {
  let folder = dirname(file);

  while (!existsSync(join(folder, "package.blood"))) {
    const parent = dirname(folder);

    if (parent === folder) throw new Error(`${file} is not inside a Blood package`);
    folder = parent;
  }

  return folder;
};

const isSource = (name: string): boolean =>
  name.endsWith(".blood") &&
  !/^(?:package|workspace|tests)\.blood$|_(?:tests|spec)\.blood$/u.test(name);

/** Keys of `package.blood` that choose which files Blood loads. */
const FILE_SELECTION = /(?:^|[{,])\s*(src|batches|unloaded)\s*:/mu;

/** The `.blood` files of a package, without its tests and without packages nested in it. */
export const packageFiles = (root: string): ReadonlyArray<string> => {
  const selection = FILE_SELECTION.exec(readFileSync(join(root, "package.blood"), "utf8"))?.[1];

  // Reading a file Blood does not load could give a name another meaning than it has in Blood.
  if (selection !== undefined) {
    throw new Error(`\`${selection}\` in ${root}/package.blood is not supported`);
  }

  const files: Array<string> = [];

  const visit = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);

      if (entry.isDirectory()) {
        const skipped = entry.name.startsWith(".") || entry.name === "node_modules";

        if (!skipped && !existsSync(join(path, "package.blood"))) visit(path);
      } else if (isSource(entry.name)) {
        files.push(path);
      }
    }
  };

  visit(root);

  return files.toSorted();
};

let latest: { readonly request: string; readonly contract: Contract } | undefined;

/**
 * The contract of the package at `root`. `open` holds the text of a file that may differ from the
 * disk, as an editor sends it. Nothing is written to disk.
 */
export const extractContract = (
  root: string,
  open?: { readonly path: string; readonly text: string },
): Contract => {
  const files = packageFiles(root).map((path) => ({
    path,
    text: path === open?.path ? open.text : readFileSync(path, "utf8"),
  }));

  const request = JSON.stringify({ files });

  if (latest?.request === request) return latest.contract;

  if (!existsSync(EXTRACTOR)) {
    throw new Error(`${EXTRACTOR} is missing; build it with \`bun run build:extractor\``);
  }

  const run = spawnSync(EXTRACTOR, {
    input: request,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

  if (run.status !== 0) throw new Error(`the contract extractor failed: ${run.stderr}`);
  const contract = parseContract(run.stdout);

  latest = { request, contract };

  return contract;
};

/** Changes when any input of a transform changes, the extractor itself included. */
export const packageFingerprint = (root: string): string => {
  const built = existsSync(EXTRACTOR) ? String(statSync(EXTRACTOR).mtimeMs) : "missing";
  const texts = packageFiles(root).map((path) => `${path}\n${readFileSync(path, "utf8")}`);

  return [built, ...texts].join("\n");
};
