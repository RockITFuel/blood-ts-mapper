/**
 * Renames one field in a copy of the Blood contract and runs `tsc` on the unchanged TypeScript
 * client. Nothing is generated in between.
 */
import { join } from "node:path";

import { ROOT } from "../../test/programs.ts";
import { copyWorkspace, TYPES } from "../../test/workspace-copy.ts";

const copy = await copyWorkspace();

const check = (): number =>
  Bun.spawnSync([join(ROOT, "node_modules/.bin/tsc"), "-p", "examples/client", "--runExternalCode"], {
    cwd: copy.folder,
    stdout: "inherit",
    stderr: "inherit",
  }).exitCode;

try {
  console.log(`1. tsc on the contract as it is: exit ${check()}\n`);
  await copy.edit(TYPES, "pub lost_energy_kwh", "pub lost_energy_mwh");
  console.log(`2. ${TYPES}: lost_energy_kwh is now lost_energy_mwh\n`);
  const exitCode = check();

  console.log(`\n3. tsc again: exit ${exitCode}`);
  process.exitCode = exitCode === 0 ? 1 : 0;
} finally {
  await copy.remove();
}
