/** The promise of the mapper: change the Blood source, run the checker, see the error. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { emitTypes } from "../mapper/src/emit.ts";
import { extractContract } from "../mapper/src/extract.ts";
import { leaksIn } from "./leaks.ts";
import { ROOT } from "./programs.ts";
import { API, CONSUMER, copyWorkspace, TYPES } from "./workspace-copy.ts";

let copy: Awaited<ReturnType<typeof copyWorkspace>>;

beforeEach(async () => {
  copy = await copyWorkspace();
});

afterEach(() => copy.remove());

const listFiles = (): ReadonlyArray<string> =>
  [...new Bun.Glob("examples/{server,client}/**/*").scanSync({ cwd: copy.folder, dot: true })].toSorted();

/** Runs the checker once and reads its diagnostics. It must leave no file behind. */
const typecheck = async (checker = "tsc") => {
  const before = listFiles();

  const run = Bun.spawn(
    [
      join(ROOT, "node_modules/.bin", checker),
      "-p",
      "examples/client",
      "--runExternalCode",
      "--pretty",
      "false",
    ],
    { cwd: copy.folder, stdout: "pipe" },
  );

  const output = await new Response(run.stdout).text();

  await run.exited;
  expect(listFiles()).toEqual(before);

  const errors = [...output.matchAll(/^(\S+)\((\d+),(\d+)\): error (\w+): (.*)$/gmu)].map(
    ([, file = "", line, column, code = "", message = ""]) => ({
      file,
      line: Number(line),
      column: Number(column),
      code,
      message,
    }),
  );

  return { exitCode: run.exitCode, output, errors };
};

describe.each(["tsc", "tsrs"])("%s", (checker) => {
  test("accepts the consumer", async () => {
    expect(await typecheck(checker)).toEqual({ exitCode: 0, output: "", errors: [] });
  });

  const breaks = [
    {
      name: "a renamed field",
      file: TYPES,
      from: "pub lost_energy_kwh: u64",
      to: "pub lost_energy_mwh: u64",
      code: "TS2551",
      at: "lost_energy_kwh",
      message: "Property 'lost_energy_kwh' does not exist on type 'AlarmCase'",
    },
    {
      name: "a field of another type",
      file: TYPES,
      from: "pub priority: u8",
      to: "pub priority: str",
      code: "TS2322",
      at: "priority: row.priority",
      message: "Type 'string' is not assignable to type 'number'",
    },
    {
      name: "a raw identifier field that becomes an Option",
      file: TYPES,
      from: "pub r#type: str",
      to: "pub r#type: Option<str>",
      code: "TS2322",
      at: "kind: row.type",
      message: "Type 'string | null' is not assignable to type 'string'",
    },
    {
      name: "a removed error",
      file: API,
      from: "-> AlarmCase fails { NotFound, Forbidden }",
      to: "-> AlarmCase fails { Forbidden }",
      code: "TS2345",
      at: '"NotFound"',
      message: "",
    },
    {
      name: "a removed method",
      file: API,
      from: '    /// Says that the process answers.\n    @http.get(path: "/health", public: true)\n    fn health() -> HealthReport\n',
      to: "",
      code: "TS2339",
      at: "health()",
      message: "Property 'health' does not exist on type 'AlarmCasesApi'",
    },
    {
      name: "a new variant of a tagged union",
      file: TYPES,
      from: "    Opened { at: Timestamp }",
      to: "    Opened { at: Timestamp }\n    Merged { into: AlarmCaseId }",
      code: "TS2345",
      at: "{\n      Opened",
      message: 'is not assignable to parameter of type \'TagHandlers<"kind", CaseEvent',
    },
    {
      name: "a value for a struct without fields",
      file: TYPES,
      from: "pub struct AssignAlarmCase {\n    pub assignee: str,",
      to: "pub struct Nothing {}\n\n@derive(std.Json, Eq, Show)\npub struct AssignAlarmCase {\n    pub assignee: Nothing,",
      code: "TS2322",
      at: "assignee, at: Timestamp",
      message: "Type 'string' is not assignable to type 'Readonly<Record<string, never>>'",
    },
    {
      name: "a parameter with another brand",
      file: API,
      from: "fn archive(id: AlarmCaseId,",
      to: "fn archive(id: AssetId,",
      code: "TS2322",
      at: "id }),\n    isReady",
      message: "Type 'AlarmCaseId' is not assignable to type 'AssetId'",
    },
  ];

  test.each(breaks)("refuses $name", async ({ file, from, to, code, at, message }) => {
    await copy.edit(file, from, to);
    const { exitCode, errors } = await typecheck(checker);
    const place = await copy.placeOf(CONSUMER, at);

    expect(exitCode).not.toBe(0);
    expect(errors).toContainEqual({
      file: CONSUMER,
      ...place,
      code,
      message: expect.stringContaining(message),
    });
  });

  test("reports an unsupported type in the .blood file, and names it", async () => {
    // Text outside ASCII before the place: the mapper counts bytes, the checker UTF-16 units.
    await copy.edit(TYPES, "/// Lifetime", "/// é € 😀 lifetime");
    await copy.edit(
      TYPES,
      "pub tags: Vec<str>",
      '@std.Json(rename: "é😀") pub tags: Set<u32>',
    );
    const { exitCode, errors } = await typecheck(checker);

    expect(exitCode).not.toBe(0);
    expect(errors).toContainEqual({
      file: TYPES,
      ...(await copy.placeOf(TYPES, "Set<u32>")),
      code: "blood1002",
      message: expect.stringContaining("`Set` has no TypeScript mapping"),
    });
  });

  test("says why the mapper could not map a file", async () => {
    await copy.edit("examples/client/tsconfig.json", '"../server"', '"../server/other"');
    const { exitCode, errors } = await typecheck(checker);

    expect(exitCode).not.toBe(0);
    expect(errors).toContainEqual({
      file: API,
      line: 1,
      column: 1,
      code: "blood1000",
      message: expect.stringContaining("is not in the `packages` option"),
    });
  });

  test("maps an error TypeScript finds in the virtual module to the .blood line", async () => {
    await copy.edit(TYPES, "pub priority: u8", '@std.Json(rename: "status") pub priority: u8');
    const { errors } = await typecheck(checker);

    expect(errors).toContainEqual({
      file: TYPES,
      ...(await copy.placeOf(TYPES, "priority: u8")),
      code: "TS2300",
      message: "Duplicate identifier 'priority'.",
    });
  });
});

test("the tests use every form of wire-types/ with its exact type", async () => {
  const run = Bun.spawn(
    [join(ROOT, "node_modules/.bin/tsc"), "-p", ".", "--runExternalCode", "--pretty", "false"],
    { cwd: ROOT, stdout: "pipe" },
  );

  expect(await new Response(run.stdout).text()).toBe("");
  expect(await run.exited).toBe(0);
});

test("the virtual module never holds any or unknown", async () => {
  await copy.edit(TYPES, "pub tags: Vec<str>", "pub tags: Set<u32>");
  const contract = extractContract(join(copy.folder, "examples/server"));

  expect(contract.diagnostics).toHaveLength(1);

  for (const file of contract.files) {
    const { text } = emitTypes(contract, file, await readFile(file, "utf8"));

    expect(leaksIn(text)).toEqual([]);
    expect(text).not.toContain("tags");
  }
});
