/**
 * Which checkers run the mapper, and what it costs. Prints Markdown.
 *
 *   bun bench/matrix.ts support     each checker on the good and on the broken consumer
 *   bun bench/matrix.ts time [n]    n timed runs each, against the same consumer on plain .ts
 *   bun bench/matrix.ts editor [n]  only the editor: n unsaved changes, each to its new diagnostics
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";

import { emitTypes } from "../mapper/src/emit.ts";
import { EXTRACTOR, extractContract } from "../mapper/src/extract.ts";
import { packageFiles } from "../mapper/src/sources.ts";
import { startEditor } from "../test/editor.ts";
import { buildPrograms, ROOT } from "../test/programs.ts";
import { API, CONSUMER, copyWorkspace, TYPES } from "../test/workspace-copy.ts";
import { type Checker, CHECKERS } from "./checkers.ts";

type Workspace = Awaited<ReturnType<typeof copyWorkspace>>;

const LINT_CONFIG = {
  options: { typeAware: true },
  categories: { correctness: "off" },
  plugins: ["effecttsgo"],
  rules: { "effecttsgo/floating-effect": "error" },
};

const run = async (checker: Checker, folder: string, extra: ReadonlyArray<string> = []) => {
  const started = performance.now();

  const child = Bun.spawn([...checker.command, ...extra], {
    cwd: folder,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...checker.env },
  });

  const [output, errors] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  const exitCode = await child.exited;

  return { exitCode, output: `${output}${errors}`.trim(), ms: performance.now() - started };
};

/** Replaces the mapped service by `.ts` files that hold the very same types. */
const usePlainTypes = async (workspace: Workspace): Promise<void> => {
  const contract = extractContract(join(workspace.folder, "examples/server"));

  for (const file of contract.files) {
    const { text } = emitTypes(contract, file, await readFile(file, "utf8"));

    await writeFile(file.replace(/\.blood$/u, ".ts"), text.replaceAll('.blood"', '.ts"'));
  }

  for (const file of packageFiles(join(workspace.folder, "examples/server"))) await rm(file);
  await workspace.edit(CONSUMER, "api.blood", "api.ts");
  const config = await workspace.read("examples/client/tsconfig.json");

  await writeFile(
    join(workspace.folder, "examples/client/tsconfig.json"),
    config.replace(/,\s*"contentMappers"[\s\S]*\]\n\}/u, "\n}"),
  );
};

const summary = (samples: ReadonlyArray<number>): string => {
  const sorted = samples.toSorted((a, b) => a - b);

  const at = (part: number): string =>
    (sorted[Math.round(part * (sorted.length - 1))] ?? Number.NaN).toFixed(0);

  return `${at(0.5)} (${at(0)}-${at(1)})`;
};

const load = (): string =>
  loadavg()
    .map((value) => value.toFixed(1))
    .join(" ");

const support = async (): Promise<void> => {
  const good = await copyWorkspace();
  const broken = await copyWorkspace();

  await broken.edit(TYPES, "pub lost_energy_kwh", "pub lost_energy_mwh");

  for (const { folder } of [good, broken]) {
    await writeFile(join(folder, "oxlintrc.json"), JSON.stringify(LINT_CONFIG));
  }

  // An Effect that nobody runs: the rule sees it only when it knows the type of `health()`.
  const probe = `import { AlarmCasesApi } from "../../../${API}";\n\nAlarmCasesApi({ baseUrl: "" }).health();\n`;

  await writeFile(join(broken.folder, "examples/client/src/probe.ts"), probe);

  for (const checker of CHECKERS) {
    const version = Bun.spawnSync([...checker.version])
      .stdout.toString()
      .trim();

    const accepted = await run(checker, good.folder);
    const refused = await run(checker, broken.folder);
    const shown = checker.command.map((part) => part.replace(`${ROOT}/`, "")).join(" ");
    const env = Object.entries(checker.env ?? {}).map(([key, value]) => `${key}=${value} `);

    console.log(`### ${checker.name}\n\nVersion: ${version}\n\n\`\`\`text`);
    console.log(`$ ${env.join("")}${shown}   # good consumer\n${accepted.output}`);
    console.log(`exit ${accepted.exitCode}`);
    console.log(`$ (the same)   # ${checker.lints === true ? "floating Effect" : "renamed field"}`);
    console.log(`${refused.output}\nexit ${refused.exitCode}\n\`\`\`\n`);
  }

  await Promise.all([good.remove(), broken.remove()]);
};

/** Milliseconds from a changed buffer to the new diagnostics of the consumer. */
const editorSamples = async (
  server: string,
  workspace: Workspace,
  file: string,
  rounds: number,
) => {
  const editor = await startEditor(
    [join(ROOT, "node_modules/.bin", server), "--lsp", "--stdio"],
    workspace.folder,
  );

  const uriOf = (path: string): string => Bun.pathToFileURL(join(workspace.folder, path)).href;
  const text = await workspace.read(file);
  const samples: Array<number> = [];

  for (const [path, languageId] of [
    [CONSUMER, "typescript"],
    [file, file.endsWith(".ts") ? "typescript" : "blood"],
  ] as const) {
    const textDocument = {
      uri: uriOf(path),
      languageId,
      version: 0,
      text: await workspace.read(path),
    };

    editor.notify("textDocument/didOpen", { textDocument });
  }

  const ask = () =>
    editor.request("textDocument/diagnostic", { textDocument: { uri: uriOf(CONSUMER) } });

  await ask();

  for (let version = 1; version <= rounds; version += 1) {
    const isBroken = version % 2 === 1;
    const changed = isBroken ? text.replace("lost_energy_kwh", "lost_energy_mwh") : text;
    const started = performance.now();

    editor.notify("textDocument/didChange", {
      textDocument: { uri: uriOf(file), version },
      contentChanges: [{ text: changed }],
    });
    const answer = JSON.stringify(await ask());

    samples.push(performance.now() - started);

    if (answer.includes("lost_energy_kwh") !== isBroken) throw new Error(`stale answer: ${answer}`);
  }

  await editor.stop();

  return samples;
};

/** The editor case has no process start in it, so it can take many more rounds. */
const timeEditor = async (blood: Workspace, plain: Workspace, rounds: number): Promise<void> => {
  const plainFile = TYPES.replace(/\.blood$/u, ".ts");

  console.log("\n| Editor, unsaved change to new diagnostics | .blood | .ts |\n| --- | --- | --- |");

  for (const server of ["tsrs", "tsc"]) {
    const mapped = summary(await editorSamples(server, blood, TYPES, rounds));
    const plainText = summary(await editorSamples(server, plain, plainFile, rounds));

    console.log(`| ${server} --lsp | ${mapped} | ${plainText} |`);
  }
};

const editorOnly = async (rounds: number): Promise<void> => {
  const blood = await copyWorkspace();
  const plain = await copyWorkspace();

  await usePlainTypes(plain);
  console.log(`${cpus()[0]?.model}, ${cpus().length} cores, ${rounds} rounds, load ${load()}`);
  await timeEditor(blood, plain, rounds);
  await Promise.all([blood.remove(), plain.remove()]);
};

const time = async (rounds: number): Promise<void> => {
  const blood = await copyWorkspace();
  const plain = await copyWorkspace();

  await usePlainTypes(plain);

  for (const { folder } of [blood, plain]) {
    await writeFile(join(folder, "oxlintrc.json"), JSON.stringify(LINT_CONFIG));
  }

  console.log(`${cpus()[0]?.model}, ${cpus().length} cores, ${rounds} rounds, load ${load()}\n`);
  console.log("| Checker | .blood cold | .ts cold | .blood warm | .ts warm |");
  console.log("| --- | --- | --- | --- | --- |");

  for (const checker of CHECKERS.filter(({ refuses }) => refuses !== true)) {
    const cells: Array<string> = [];

    for (const warm of [false, true]) {
      if (warm && checker.lints === true) {
        cells.push("-", "-");
        continue;
      }

      const extra = warm ? ["--incremental", "--tsBuildInfoFile", "saved.tsbuildinfo"] : [];
      const samples: ReadonlyArray<Array<number>> = [[], []];
      const folders = [blood.folder, plain.folder];
      const failed = [false, false];

      // Round 0 fills the file cache and writes the build info; it is not counted.
      for (let round = 0; round <= rounds; round += 1) {
        for (const [index, folder] of folders.entries()) {
          if (failed[index] === true) continue;
          const { exitCode, ms } = await run(checker, folder, extra);

          failed[index] = exitCode !== 0;

          if (round > 0) samples[index]?.push(ms);
        }
      }

      cells.push(...samples.map((one, index) => (failed[index] === true ? "fails" : summary(one))));

      for (const folder of folders) await rm(join(folder, "saved.tsbuildinfo"), { force: true });
    }

    console.log(`| ${checker.name} | ${cells.join(" | ")} |`);
  }

  await timeEditor(blood, plain, rounds);

  const files = await Promise.all(
    packageFiles(join(blood.folder, "examples/server")).map(async (path) => ({
      path,
      text: await readFile(path, "utf8"),
    })),
  );

  const stdin = Buffer.from(JSON.stringify({ files }));

  const extractor = Array.from({ length: rounds }, () => {
    const started = performance.now();

    Bun.spawnSync([EXTRACTOR], { stdin });

    return performance.now() - started;
  });

  console.log(`\nExtractor process alone: ${summary(extractor)}\n\nload after ${load()}`);
  await Promise.all([blood.remove(), plain.remove()]);
};

const [mode, given] = process.argv.slice(2);

buildPrograms();

if (mode === "time") await time(Number(given ?? 15));
else if (mode === "editor") await editorOnly(Number(given ?? 200));
else await support();
