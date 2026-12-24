/** Runs `blood check` and `blood test` on the three Blood packages, with the compiler the build uses. */
import { compiler, ROOT } from "../test/programs.ts";

for (const verb of ["check", "test"]) {
  const { exitCode } = Bun.spawnSync([compiler(), verb], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });

  if (exitCode !== 0) process.exit(exitCode);
}
