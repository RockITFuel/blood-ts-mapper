/** Maps, any JSON, untagged unions, omitted options and two services in one file, against a Blood server. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Effect from "effect/Effect";
import type { Json } from "effect/Schema";

import { emitTypes } from "../mapper/src/emit.ts";
import { extractContract } from "../mapper/src/extract.ts";
import { type Leaks, leaksIn, sameType } from "./leaks.ts";
import { ROOT, startServer } from "./programs.ts";
import {
  CatalogApi,
  type Change,
  type Filter,
  type Folder,
  type Page,
  type Product,
  type RawJson,
  type Search,
  SearchApi,
} from "./wire-types/shapes_api.blood";

const run = Effect.runPromise;

const failureOf = <Value, Failure>(effect: Effect.Effect<Value, Failure>): Promise<Failure> =>
  run(Effect.flip(effect));

/** A server that keeps the bodies it gets, and gives every request the same answer. */
const answering = (answer: string) => {
  const bodies: Array<string> = [];

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      bodies.push(await request.text());

      return new Response(answer);
    },
  });

  return { bodies, baseUrl: server.url.origin, [Symbol.dispose]: () => void server.stop(true) };
};

const PRODUCT: Product = {
  name: "a",
  note: null,
  parts: { "": { name: "b", weight: 2n ** 64n - 1n }, "é 😀": { name: "c", weight: null } },
  stock: { x: null, y: 0n },
  groups: { g: { h: [1, 2] }, empty: {} },
  extra: { nested: [1, "a", null, { deep: true }] },
  settings: [0.5, -0, { a: {} }],
  "in-line": "text",
};

describe("against the Blood server", () => {
  let servers: ReadonlyArray<Awaited<ReturnType<typeof startServer>>>;

  beforeAll(async () => {
    servers = await Promise.all([
      startServer("wire-types", "CatalogApi"),
      startServer("wire-types", "SearchApi"),
    ]);
  });
  afterAll(async () => {
    await Promise.all(servers.map((server) => server.stop()));
  });

  const catalog = () => CatalogApi({ baseUrl: servers[0]?.baseUrl ?? "" });

  const search = () => SearchApi({ baseUrl: servers[1]?.baseUrl ?? "" });

  test("maps and any JSON come back as they were sent", async () => {
    expect(await run(catalog().product({ input: PRODUCT }))).toEqual(PRODUCT);
    const folder: Folder = {
      folders: { a: { folders: {} }, b: { folders: { c: { folders: {} } } } },
    };
    const map = { a: 2n ** 64n - 1n };

    expect(await run(catalog().folder({ input: folder }))).toEqual(folder);
    expect(await run(catalog().map({ input: map }))).toEqual(map);
  });

  test("a key that means something in JavaScript is a key like any other", async () => {
    const input = Object.fromEntries([
      ["__proto__", 1n],
      ["constructor", 2n],
      ["toString", 3n],
    ]);

    const answer = await run(catalog().map({ input }));

    expect(Object.entries(answer).toSorted()).toEqual(Object.entries(input).toSorted());
  });

  test("every JSON value is any JSON", async () => {
    const values: ReadonlyArray<Json> = [null, true, 0, -1.5, "", "é", [], {}, [{ a: [null] }]];

    for (const input of values) {
      expect(await run(catalog().raw({ input }))).toEqual(input);
      expect(await run(catalog().value({ input }))).toEqual(input);
      expect(await run(search().raw({ input }))).toEqual(input);
    }
  });

  test("an Option may be left out of what is sent, and is null in the answer", async () => {
    const { note: _, ...product } = PRODUCT;
    const input: Product = { ...product, parts: { p: { name: "b" } } };

    expect(await run(catalog().product({ input }))).toEqual({
      ...PRODUCT,
      parts: { p: { name: "b", weight: null } },
    });
    // A form often holds the key with nothing in it.
    expect(await run(catalog().product({ input: { ...PRODUCT, note: undefined } }))).toEqual(
      PRODUCT,
    );
    const changes: ReadonlyArray<Change> = [{ kind: "Renamed", to: "b" }, { kind: "Removed" }];

    expect(await run(catalog().changes({ input: changes }))).toEqual([
      { kind: "Renamed", to: "b", reason: null },
      { kind: "Removed" },
    ]);
  });

  test("every variant of an untagged union comes back as itself", async () => {
    const filters: ReadonlyArray<Filter> = [
      { min: 1n, max: 2n, "unit name": "kg" },
      { value: 2n ** 64n - 1n },
      "every one",
      "some text",
      [{ value: 1n }, "a", ["b"]],
      7n,
    ];

    for (const input of filters) expect(await run(search().filter({ input }))).toEqual(input);
    expect(await run(search().filter({ input: { min: 1n, max: 2n } }))).toEqual({
      min: 1n,
      max: 2n,
      "unit name": null,
    });
    const query: Search = { filter: 1n, named: { a: "b", c: { value: 1n } } };

    expect(await run(search().query({ input: query }))).toEqual({ ...query, fallback: null });
  });

  test("an answer that is not sent has every key", async () => {
    expect(await run(search().page())).toEqual({ names: ["a"], next: null });
  });

  test("Blood refuses what the types refuse", async () => {
    const post = async (body: string): Promise<number> =>
      (await fetch(`${servers[1]?.baseUrl}/search/filter`, { method: "POST", body })).status;

    expect(await post('{"value":1}')).toBe(200);

    for (const body of ['{"min":1}', "null", "-1", "{}"]) {
      expect([body, await post(body)]).toEqual([body, 422]);
    }
  });
});

describe("against a server that misbehaves", () => {
  test("a key that is left out is not in the body", async () => {
    using server = answering("{}");
    const { note: _, ...input } = PRODUCT;
    const api = CatalogApi({ baseUrl: server.baseUrl });

    await failureOf(api.product({ input }));
    await failureOf(api.product({ input: { ...input, note: undefined } }));
    expect(server.bodies).toHaveLength(2);

    for (const body of server.bodies) expect(Object.keys(JSON.parse(body))).not.toContain("note");
  });

  test("an answer without a key is refused, also when the type is one that is sent", async () => {
    const calls = [
      { answer: '{"names":[]}', call: (baseUrl: string) => Effect.asVoid(SearchApi({ baseUrl }).page()) },
      {
        answer: '{"min":1,"max":2}',
        call: (baseUrl: string) => Effect.asVoid(SearchApi({ baseUrl }).filter({ input: 1n })),
      },
      {
        answer: '{"a":"1"}',
        call: (baseUrl: string) => Effect.asVoid(CatalogApi({ baseUrl }).map({ input: {} })),
      },
    ];

    for (const { answer, call } of calls) {
      using server = answering(answer);

      expect(await failureOf(call(server.baseUrl))).toMatchObject({
        reason: "InvalidAnswer",
      });
    }
  });

  test("any JSON with a number JavaScript would round is refused instead", async () => {
    using server = answering('{"id":9007199254740993}');
    const call = CatalogApi({ baseUrl: server.baseUrl }).raw({ input: null });

    expect(await failureOf(call)).toMatchObject({ reason: "InvalidAnswer" });
  });

  test("a key with half a surrogate pair is refused before it is sent", async () => {
    using server = answering("{}");
    const call = CatalogApi({ baseUrl: server.baseUrl }).map({ input: { "\ud800": 1n } });

    expect(await failureOf(call)).toMatchObject({ reason: "InvalidInput" });
    expect(server.bodies).toEqual([]);
  });
});

type Answer<Call> = Call extends (...input: never) => Effect.Effect<infer Value, infer _> ? Value : 0;

test("the types are exact, and hold no any and no unknown", () => {
  sameType<RawJson, Json>();
  sameType<Product["note"], string | null | undefined>();
  sameType<Product["stock"], { readonly [key: string]: bigint | null }>();
  sameType<Page["next"], string | null>();
  sameType<Extract<Change, { kind: "Renamed" }>["to"], string>();
  sameType<Answer<CatalogApi["value"]>, Json>();
  sameType<Answer<SearchApi["raw"]>, Json>();
  sameType<Leaks<Product | Folder | Change | Filter | Search | Page>, never>();
  sameType<Leaks<Answer<CatalogApi[keyof CatalogApi]>>, never>();
  sameType<Leaks<Answer<SearchApi[keyof SearchApi]>>, never>();

  // The controls: a planted leak is found, also deep inside.
  sameType<Leaks<{ readonly a: ReadonlyArray<{ readonly b?: any }> }>, "any">();
  sameType<Leaks<{ readonly a: { readonly [key: string]: unknown } }>, "unknown">();
  // @ts-expect-error `sameType` itself tells two types apart.
  sameType<Page["next"], string | null | undefined>();
});

test("the text of every module holds no any and no unknown, and a planted one is found", async () => {
  const contract = extractContract(join(ROOT, "test/wire-types"));

  expect(contract.diagnostics).toEqual([]);

  for (const file of contract.files) {
    const { text } = emitTypes(contract, file, await readFile(file, "utf8"));
    const planted = text.replace("export {};", "export type Leak = { readonly a: any };");

    expect([file, leaksIn(text)]).toEqual([file, []]);
    expect(leaksIn(planted)).toEqual(["any"]);
    expect(leaksIn(`${text}export type Leak = ReadonlyArray<unknown>;`)).toEqual(["unknown"]);
  }

  expect(leaksIn('interface A { readonly any: string; readonly b: "unknown"; }')).toEqual([]);
});

test("a type that is only answered has every key, until another service of the file sends it", async () => {
  const folder = await mkdtemp(join(tmpdir(), "blood-sent-"));
  const file = join(folder, "a.blood");

  const service = (name: string, method: string): string =>
    `@derive(http.Api) @http.api(prefix: "/${name}") service ${name} { ${method} }\n`;

  const answered = `@derive(std.Json) struct Row { note: Option<str>, inner: Vec<Inner> }
@derive(std.Json) struct Inner { note: Option<u8> }
${service("A", '@http.get(path: "/a") fn get() -> Row')}`;

  const typesOf = async (text: string): Promise<string> => {
    await writeFile(file, text);

    return emitTypes(extractContract(folder), file, text).text;
  };

  try {
    await writeFile(join(folder, "package.blood"), 'Package {\n    name: "a"\n}\n');
    expect(await typesOf(answered)).not.toContain("note?:");
    const both = await typesOf(
      `${answered}${service("B", '@http.post(path: "/b") fn set(row: Row) -> ()')}`,
    );

    expect(both).toContain("interface Row { readonly note?: string | null;");
    expect(both).toContain("interface Inner { readonly note?: number | null;");
    expect(both).toContain("export interface A {");
    expect(both).toContain("export interface B {");
  } finally {
    await rm(folder, { recursive: true });
  }
});
