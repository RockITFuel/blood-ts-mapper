import { cp, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROOT } from "./programs.ts";

export const CONSUMER = "examples/client/src/consumer.ts";

export const TYPES = "examples/server/contract.blood";

export const API = "examples/server/api.blood";

/** A copy of the service and its consumer that a test may break. */
export const copyWorkspace = async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "blood-ts-")));

  await cp(join(ROOT, "examples/server"), join(folder, "examples/server"), { recursive: true });
  await cp(join(ROOT, "examples/client"), join(folder, "examples/client"), { recursive: true });
  await symlink(join(ROOT, "node_modules"), join(folder, "node_modules"));
  const read = (file: string): Promise<string> => readFile(join(folder, file), "utf8");

  return {
    folder,
    read,
    edit: async (file: string, from: string, to: string): Promise<void> => {
      const text = await read(file);

      if (!text.includes(from)) throw new Error(`${file} does not hold: ${from}`);
      await writeFile(join(folder, file), text.replace(from, to));
    },
    /** Line and column of `text`, counted from 1 in UTF-16 units, as a checker prints them. */
    placeOf: async (file: string, text: string) => {
      const lines = ((await read(file)).split(text)[0] ?? "").split("\n");

      return { line: lines.length, column: (lines.at(-1) ?? "").length + 1 };
    },
    remove: () => rm(folder, { recursive: true }),
  };
};
