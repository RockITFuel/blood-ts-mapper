/**
 * Which Blood sources decide a contract, and whether two readings of them say the same. A contract
 * follows the files of its own package only: the extractor refuses a type of another package. So an
 * edit in one package leaves the contracts of the others as they are.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import type { Contract, Span } from "./ir.ts";

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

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

/** The text of a file that may differ from the disk, as an editor sends it. */
export interface OpenFile {
  readonly path: string;
  readonly text: string;
}

/** Everything a contract is made of. */
export const readSources = (root: string, open?: OpenFile): ReadonlyArray<OpenFile> =>
  packageFiles(root).map((path) => ({
    path,
    text: path === open?.path ? open.text : readFileSync(path, "utf8"),
  }));

const byText = (left: string, right: string): number => (left < right ? -1 : Number(left > right));

/** JSON with the keys of every object in one order, so equal values have equal text. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "object" && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).toSorted(([a], [b]) => byText(a, b)))
      : item,
  );

/**
 * The hash of what a contract says, not of how its source is laid out. White space, comments, the
 * order of services and methods, and the place of the package on the disk do not change it; a name, a
 * type, a route, a refusal or the file that declares something does. The order of fields, variants and
 * parameters counts: an untagged union takes the first variant that fits.
 */
export const contractHash = (contract: Contract, root: string): string => {
  const fileOf = ({ file }: Span): string =>
    relative(root, contract.files[file] ?? "")
      .split(sep)
      .join("/");

  const declared = <Item extends { readonly name: string; readonly span: Span }>(
    items: ReadonlyArray<Item>,
  ) =>
    items
      .map((item) => ({ ...item, file: fileOf(item.span) }))
      .toSorted((a, b) => byText(`${a.name}\0${a.file}`, `${b.name}\0${b.file}`));

  const said = {
    version: contract.version,
    types: declared(contract.types),
    errors: declared(contract.errors),
    services: declared(contract.services).map((service) => ({
      ...service,
      methods: service.methods.toSorted((a, b) => byText(a.name, b.name)),
    })),
    diagnostics: contract.diagnostics
      .map(({ code, message, span }) => ({ code, message, file: fileOf(span) }))
      .toSorted((a, b) => byText(canonical(a), canonical(b))),
  };

  return sha256(canonical(withoutSpans(said)));
};

/** Positions are of no use in a browser, and an absolute path has no place in a bundle. */
export const withoutSpans = <Item>(value: Item): Item =>
  JSON.parse(
    JSON.stringify(value, (key, item) =>
      key === "span" || key.endsWith("_span") ? undefined : item,
    ),
  );
