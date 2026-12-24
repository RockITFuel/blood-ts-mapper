import { resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "..");

const PROGRAMS = [
  { entry: "contract_cli.main", output: "out/blood-contract" },
  { entry: "alarm_cases.main", output: "out/alarm-cases" },
  { entry: "wire_types.main", output: "out/wire-types" },
];

/** The compiler: `BLOOD` when it is set, otherwise `blood` on the PATH. */
export const compiler = (): string => {
  const found = process.env.BLOOD ?? Bun.which("blood");

  if (!found) {
    throw new Error("`blood` is not on the PATH; install it, or set BLOOD to the path of the binary");
  }

  return found;
};

/** Unchanged programs come out of Blood's own cache. */
export const buildPrograms = (): void => {
  const blood = compiler();

  for (const { entry, output } of PROGRAMS) {
    const run = Bun.spawnSync([blood, "build", entry, "-o", output], { cwd: ROOT });

    if (!run.success) throw new Error(`blood build ${entry}: ${run.stdout}${run.stderr}`);
  }
};

/** A Blood HTTP server on a free loopback port. Disposing it stops the process. */
export const startServer = async (program = "alarm-cases", ...args: ReadonlyArray<string>) => {
  const child = Bun.spawn([resolve(ROOT, "out", program), ...args], { stdout: "pipe" });
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  const port = /^listening on (\d+)$/mu.exec(new TextDecoder().decode(value))?.[1];

  const stop = async (): Promise<void> => {
    child.kill("SIGTERM");
    await child.exited;
  };

  if (port === undefined) {
    await stop();
    throw new Error("the Blood server did not print its port");
  }

  return { baseUrl: `http://127.0.0.1:${port}`, stop, [Symbol.asyncDispose]: stop };
};
