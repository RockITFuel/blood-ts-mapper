import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type Contract, parseContract } from "./ir.ts";
import { type OpenFile, readSources, sha256 } from "./sources.ts";

/** The native program built from `extractor/`. */
export const EXTRACTOR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../out/blood-contract",
);

/** Changes when the extractor is built again, also while an editor keeps this process alive. */
export const extractorStamp = (): string => {
  const file = statSync(EXTRACTOR, { throwIfNoEntry: false });

  return file === undefined ? "missing" : `${file.size}:${file.mtimeMs}`;
};

/**
 * The last contracts of each package, by the hash of their sources. Each package has its own, so an
 * edit in one runs the extractor for that one alone. More than one, because an editor asks in turn
 * for the package with the text on disk and with the text of the file that is open.
 */
const known = new Map<string, Map<string, Contract>>();

const KEPT_PER_PACKAGE = 8;

const runExtractor = (request: string): Contract => {
  if (!existsSync(EXTRACTOR)) {
    throw new Error(`${EXTRACTOR} is missing; build it with \`bun run build\``);
  }

  const run = spawnSync(EXTRACTOR, {
    input: request,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

  if (run.status !== 0) throw new Error(`the contract extractor failed: ${run.stderr}`);

  return parseContract(run.stdout);
};

/**
 * The contract of the package at `root`. `open` holds the text of a file that may differ from the
 * disk, as an editor sends it. Nothing is written to disk.
 */
export const extractContract = (root: string, open?: OpenFile): Contract => {
  const request = JSON.stringify({ files: readSources(root, open) });
  const key = sha256(`${extractorStamp()}\n${request}`);
  const kept = known.get(root) ?? new Map<string, Contract>();
  const contract = kept.get(key) ?? runExtractor(request);

  known.set(root, kept);
  // Taken out and put back, so the first one is always the one that was used longest ago.
  kept.delete(key);
  kept.set(key, contract);

  for (const old of [...kept.keys()].slice(0, -KEPT_PER_PACKAGE)) kept.delete(old);

  return contract;
};
