import { join } from "node:path";

import { ROOT } from "../test/programs.ts";

const bin = (name: string): string => join(ROOT, "node_modules/.bin", name);

const EFFECT = bin("effect-tsgo");

/** `bun check` came with Bun 1.5; this one is pinned, whatever Bun runs the script. */
const BUN = join(ROOT, "node_modules", `bun-check-${process.platform}-${process.arch}`, "bin/bun");

const CHECK = ["-p", "examples/client", "--runExternalCode", "--pretty", "false"];

const LINT = ["oxlint", "--config", "oxlintrc.json", "examples/client/src"];

export interface Checker {
  readonly name: string;
  readonly version: ReadonlyArray<string>;
  readonly command: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  /** A linter has no build info, and reports the lint probe instead of the broken field. */
  readonly lints?: boolean;
  /** Listed to show that it refuses the project, so it has no timing. */
  readonly refuses?: boolean;
}

const compiler = (name: string, ...run: ReadonlyArray<string>): Checker => ({
  name,
  version: [...run, "--version"],
  command: [...run, ...CHECK],
});

const linter = (name: string, env: Readonly<Record<string, string>>): Checker => ({
  name,
  version: [bin("oxlint"), "--version"],
  command: [EFFECT, "--tsrs-lint", ...LINT],
  env,
  lints: true,
});

export const CHECKERS: ReadonlyArray<Checker> = [
  compiler("tsc 7.1.2", bin("tsc")),
  compiler("tsrs 7.1.0", bin("tsrs")),
  { ...compiler("bun check 1.5.0", BUN, "check"), version: [BUN, "--revision"] },
  compiler("effect-tsgo 0.79.0 tsrs", EFFECT, "tsrs"),
  compiler("effect-tsgo 0.79.0 tsc", EFFECT, "tsc"),
  linter("oxlint 1.98.0 --tsrs-lint, TSRS_LINT_RUN_EXTERNAL_CODE=1", {
    TSRS_LINT_RUN_EXTERNAL_CODE: "1",
  }),
  { ...linter("oxlint 1.98.0 --tsrs-lint, without the variable", {}), refuses: true },
];
