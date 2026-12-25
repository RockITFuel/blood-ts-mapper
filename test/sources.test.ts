/** What an edit invalidates: the contract of its own package, and only when it says something else. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extractContract } from "../mapper/src/extract.ts";
import { contractHash } from "../mapper/src/sources.ts";
import { ROOT } from "./programs.ts";

const API = `namespace shop

@derive(std.Json)
pub struct Row { pub name: str, pub note: Option<str> }

@derive(http.Api)
pub service RowsApi {
    @http.get(path: "/rows") fn list() -> Vec<Row>
    @http.post(path: "/rows") fn add(row: Row) -> Row
}
`;

let folder: string;

const writePackage = async (name: string, api: string): Promise<void> => {
  await mkdir(join(folder, name), { recursive: true });
  await writeFile(join(folder, name, "package.blood"), 'Package {\n    name: "shop"\n}\n');
  await writeFile(join(folder, name, "api.blood"), api);
};

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), "blood-sources-")));
  await writePackage("shop", API);
  await writePackage("depot", API);
});

afterEach(() => rm(folder, { recursive: true }));

const contractOf = (name: string) => extractContract(join(folder, name));

const hashOf = (name: string): string => contractHash(contractOf(name), join(folder, name));

describe("the cache", () => {
  test("an edit in one package leaves the contract of the other as it is", async () => {
    const [shop, depot] = [contractOf("shop"), contractOf("depot")];

    // The very same object: the extractor did not run again.
    expect(contractOf("shop")).toBe(shop);
    await writePackage("depot", API.replace("name: str", "title: str"));
    expect(contractOf("shop")).toBe(shop);
    // The control: the package of the edit is read again, and says the new name.
    expect(contractOf("depot")).not.toBe(depot);
    expect(JSON.stringify(contractOf("depot").types)).toContain("title");
  });

  test("a file outside every package, and a test in one, reach no contract", async () => {
    const shop = contractOf("shop");

    await writeFile(join(folder, "loose.blood"), "struct Loose { n: u8 }");
    await writeFile(join(folder, "shop/api_tests.blood"), "struct Loose { n: u8 }");
    expect(contractOf("shop")).toBe(shop);
    await writeFile(join(folder, "shop/other.blood"), "struct Loose { n: u8 }");
    expect(contractOf("shop")).not.toBe(shop);
  });

  test("the text of an open file and the text on disk stay known beside each other", () => {
    const open = { path: join(folder, "shop/api.blood"), text: API.replace("name:", "title:") };
    const onDisk = contractOf("shop");
    const unsaved = extractContract(join(folder, "shop"), open);

    expect(unsaved).not.toBe(onDisk);
    expect(contractOf("shop")).toBe(onDisk);
    expect(extractContract(join(folder, "shop"), open)).toBe(unsaved);
  });
});

describe("the hash of a contract", () => {
  const layouts: Readonly<Record<string, (api: string) => string>> = {
    "white space, comments and line ends": (api) =>
      `// é 😀\n\n${api.replaceAll("{ pub", "{\n\n    /// doc\n    pub")}`.replaceAll("\n", "\r\n"),
    "the order of declarations and methods": (api) => {
      const [namespace = "", row = "", service = ""] = api.trimEnd().split("\n\n");
      const [derive, open, list, add, close] = service.split("\n");

      return [namespace, [derive, open, add, list, close].join("\n"), row, ""].join("\n\n");
    },
    "code that is no contract": (api) => `${api}\nstruct Own { n: Set<u8> }\nfn f() -> u8 { 1 }\n`,
  };

  test.each(Object.entries(layouts))("does not see %s", async (_, change) => {
    const before = hashOf("shop");

    expect(change(API)).not.toBe(API);
    await writePackage("shop", change(API));
    expect(contractOf("shop").diagnostics).toEqual([]);
    expect(hashOf("shop")).toBe(before);
  });

  test("is the same in every folder", async () => {
    await writePackage("elsewhere/shop", API);
    expect(hashOf("elsewhere/shop")).toBe(hashOf("shop"));
  });

  const meanings = [
    ["name: str", "title: str"],
    ["name: str", "name: u8"],
    ["pub name: str, pub note: Option<str>", "pub note: Option<str>, pub name: str"],
    ['get(path: "/rows")', 'get(path: "/row")'],
    ["fn list()", "fn all()"],
    ["name: str", "name: Set<u8>"],
  ] as const;

  test.each(meanings)("sees that `%s` became `%s`", async (from, to) => {
    const before = hashOf("shop");

    await writePackage("shop", API.replace(from, to));
    expect(hashOf("shop")).not.toBe(before);
  });
});

describe("the mapper process", () => {
  /** What the checker compares to know whether its transforms still stand. */
  const identityOf = async (packages: ReadonlyArray<string>): Promise<string> => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "openProject",
      params: {
        configFileName: join(folder, "tsconfig.json"),
        projectHandle: "p",
        options: { packages },
      },
    });

    const child = Bun.spawn(["bun", join(ROOT, "mapper/src/server.ts")], {
      stdin: Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`),
      stdout: "pipe",
    });

    const output = await new Response(child.stdout).text();

    return JSON.parse(output.slice(output.indexOf("{"))).result.configIdentity;
  };

  test("a project follows the packages it names, and what they say", async () => {
    const [shop, both] = await Promise.all([identityOf(["shop"]), identityOf(["shop", "depot"])]);

    await writePackage("depot", API.replace("name: str", "title: str"));
    expect(await identityOf(["shop"])).toBe(shop);
    expect(await identityOf(["shop", "depot"])).not.toBe(both);
    await writePackage("shop", `// a comment\n${API}`);
    expect(await identityOf(["shop"])).toBe(shop);
    await writePackage("shop", API.replace("name: str", "title: str"));
    expect(await identityOf(["shop"])).not.toBe(shop);
  });

  test("a package that cannot be read gets another identity after the next edit", async () => {
    await writePackage("shop", "struct Open {");
    const broken = await identityOf(["shop"]);

    expect(broken).toMatch(/^[\da-f]{64}$/u);
    await writePackage("shop", API);
    expect(await identityOf(["shop"])).not.toBe(broken);
  });
});
