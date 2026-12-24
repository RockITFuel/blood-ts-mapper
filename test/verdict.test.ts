/** `tsc`, `tsrs`, the Bun plugin and the Vite plugin give one verdict on a package, also about a file nobody imports. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { bloodBun, bloodVite } from "blood-content-mapper/plugin";
import { build as viteBuild } from "vite";

import { ROOT } from "./programs.ts";
import { API, copyWorkspace } from "./workspace-copy.ts";

let copy: Awaited<ReturnType<typeof copyWorkspace>>;

beforeEach(async () => {
  copy = await copyWorkspace();
});

afterEach(() => copy.remove());

const check = async (checker: string): Promise<string> => {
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

  return await new Response(run.stdout).text();
};

/** The error of a build of the service, or nothing. */
const buildWith = async (run: (entry: string) => Promise<unknown>): Promise<string> => {
  try {
    await run(join(copy.folder, API));

    return "";
  } catch (error) {
    return error instanceof AggregateError ? error.errors.map(String).join("\n") : String(error);
  }
};

/** What each of the four says, without the notation in which it writes a position. */
const verdicts = () =>
  Promise.all([
    check("tsc"),
    check("tsrs"),
    buildWith((entry) => Bun.build({ entrypoints: [entry], plugins: [bloodBun] })),
    buildWith((entry) =>
      viteBuild({
        root: copy.folder,
        configFile: false,
        logLevel: "silent",
        plugins: [bloodVite()],
        build: { write: false, lib: { entry, formats: ["es"] } },
      }),
    ),
  ]).then((all) => all.map((text) => text.replaceAll(/\((\d+),(\d+)\)/gu, ":$1:$2")));

const NAMESPACE = "namespace alarm_cases\n";

const accepted = {
  "a generic call as a default": "struct Cache { hits: Map<str, u64> = Map.new<str, u64>() }",
  "a function type": "struct Hook { run: Option<fn(u64) -> u64> }",
  "an opening brace in an interpolation":
    'fn opens(s: str) -> str { "${s.replace("{", "")}" }\nstruct Own { n: u8 }',
};

test.each(Object.entries(accepted))("%s in another file is accepted by all", async (_, text) => {
  await writeFile(join(copy.folder, "examples/server/other.blood"), `${NAMESPACE}${text}\n`);
  expect(await verdicts()).toEqual(["", "", "", ""]);
});

const refused = [
  {
    name: "a file the parser does not read",
    text: "struct Open { a: u8",
    message: "unclosed delimiter",
    at: "2:13",
  },
  {
    name: "a service with a type that has no mapping",
    text: '@derive(http.Api) service OtherApi { @http.get(path: "/o") fn o() -> Map<str, u8> }',
    message: "`Map` has no TypeScript mapping",
    at: "2:70",
  },
];

test.each(refused)("$name is refused by all at its place", async ({ text, message, at }) => {
  await writeFile(join(copy.folder, "examples/server/other.blood"), `${NAMESPACE}${text}\n`);

  for (const verdict of await verdicts()) {
    expect(verdict).toContain(message);
    expect(verdict).toContain(`other.blood:${at}`);
  }
});
