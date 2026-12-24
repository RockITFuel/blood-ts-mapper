/** Every form a contract may hold, sent to a Blood server and back. `wire-types/` answers what it got. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import * as Effect from "effect/Effect";

import {
  NoPrefixApi,
  PlainPrefixApi,
  SlashPrefixApi,
  TrailingSlashApi,
  TwoSlashesApi,
} from "./wire-types/paths_api.blood";
import { SiblingsApi } from "./wire-types/siblings_api.blood";
import {
  Count,
  type Containers,
  type Expression,
  Label,
  type Names,
  type Numbers,
  type Sort,
  type Tagged,
  type Tree,
  type Untagged,
  WireTypesApi,
} from "./wire-types/wire_types_api.blood";
import { startServer } from "./programs.ts";

const SMALLEST: Numbers = {
  a_u8: 0,
  a_u16: 0,
  a_u32: 0,
  a_u64: 0n,
  a_i8: -128,
  a_i16: -32_768,
  a_i32: -2_147_483_648,
  a_i64: -(2n ** 63n),
  a_f64: -Number.MAX_VALUE,
};

const LARGEST: Numbers = {
  a_u8: 255,
  a_u16: 65_535,
  a_u32: 4_294_967_295,
  a_u64: 2n ** 64n - 1n,
  a_i8: 127,
  a_i16: 32_767,
  a_i32: 2_147_483_647,
  a_i64: 2n ** 63n - 1n,
  a_f64: Number.MAX_VALUE,
};

const TEXTS = ["", "a b+c%20&d=e?f#g", 'quote " and \\ and \n', "é 😀"];

let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  server = await startServer("wire-types");
});
afterAll(() => server.stop());

const api = () => WireTypesApi({ baseUrl: server.baseUrl });

const run = Effect.runPromise;

const failureOf = <Value, Failure>(effect: Effect.Effect<Value, Failure>): Promise<Failure> =>
  run(Effect.flip(effect));

describe("in a body", () => {
  test("every scalar keeps its limits", async () => {
    for (const input of [SMALLEST, LARGEST]) {
      expect(await run(api().numbers({ input }))).toEqual(input);
    }

    for (const a_f64 of [-0, 0.1, Number.MIN_VALUE, 1e21, 2 ** 53]) {
      expect((await run(api().numbers({ input: { ...LARGEST, a_f64 } }))).a_f64).toBe(a_f64);
    }
  });

  test("-0 is 0 for an integer, which Blood does not read with a sign", async () => {
    const zeros = { a_u8: -0, a_u16: -0, a_u32: -0, a_i8: -0, a_i16: -0, a_i32: -0 };
    const answer = await run(api().numbers({ input: { ...LARGEST, ...zeros } }));

    expect(answer).toStrictEqual({
      ...LARGEST,
      a_u8: 0,
      a_u16: 0,
      a_u32: 0,
      a_i8: 0,
      a_i16: 0,
      a_i32: 0,
    });
    const { input } = received({ ...LARGEST, ...zeros }, "x", "type");

    for (const call of [api().in_path(input), api().in_query(input)]) {
      expect((await run(call)).numbers).toMatchObject({ a_u8: 0, a_u32: 0, a_i32: 0 });
    }
  });

  test("a number past its limits is refused before it is sent", async () => {
    const past: ReadonlyArray<Partial<Numbers>> = [
      { a_u8: 256 },
      { a_u16: 65_536 },
      { a_u32: 4_294_967_296 },
      { a_u64: 2n ** 64n },
      { a_i8: 128 },
      { a_i16: 32_768 },
      { a_i32: 2_147_483_648 },
      { a_i64: 2n ** 63n },
      { a_u8: -1 },
      { a_u64: -1n },
      { a_i8: -129 },
      { a_i64: -(2n ** 63n) - 1n },
      { a_u8: 0.5 },
      { a_f64: Number.NaN },
      { a_f64: Number.POSITIVE_INFINITY },
    ];

    for (const change of past) {
      const input = { ...LARGEST, ...change };

      expect(await failureOf(api().numbers({ input }))).toMatchObject({ reason: "InvalidInput" });
    }
  });

  test("options and lists in every combination", async () => {
    const full: Containers = {
      text: TEXTS.join(""),
      flag: true,
      option: "",
      list: [0n, 2n ** 64n - 1n],
      list_of_options: [null, 1n],
      option_of_list: [],
      list_of_lists: [[], [1, 2]],
      empty: {},
    };

    const bare: Containers = {
      text: "",
      flag: false,
      option: null,
      list: [],
      list_of_options: [],
      option_of_list: null,
      list_of_lists: [],
      empty: {},
    };

    for (const input of [full, bare]) {
      expect(await run(api().containers({ input }))).toEqual(input);
    }
  });

  test("names that mean something in JavaScript", async () => {
    const input: Names = {
      constructor: "a",
      // Written bare, this key would set the prototype of the object.
      ["__proto__"]: "b",
      default: "c",
      delete: "d",
      type: "e",
      "héé x-y": "f",
    };

    const answer = await run(api().names({ input }));

    expect(Object.entries(answer)).toEqual(Object.entries(input));
    expect(await run(api().constructor())).toBe(true);
  });

  test("every form of an enum", async () => {
    const untagged: ReadonlyArray<Untagged> = [
      "Unit",
      { Data: { n: 1, note: null } },
      "Hollow",
      { "other name": { n: 2 } },
      "type",
    ];

    const tagged: ReadonlyArray<Tagged> = [
      { kind: "Unit" },
      { kind: "other name", n: 1, group: { members: [{ kind: "Hollow" }] } },
    ];

    expect(await run(api().untagged({ input: untagged }))).toEqual(untagged);
    expect(await run(api().tagged({ input: tagged }))).toEqual(tagged);
  });

  test("types that contain themselves", async () => {
    const tree: Tree = { value: 1, children: [{ value: 2, children: [] }] };
    const sum: Expression = {
      Sum: { items: [{ Leaf: { n: 1 } }, "Zero", { Sum: { items: [] } }] },
    };

    expect(await run(api().tree({ input: tree }))).toEqual(tree);
    expect(await run(api().delete({ input: tree }))).toEqual(tree);
    expect(await run(api().expression({ input: sum }))).toEqual(sum);
  });

  test("a body that is not an object, and an answer without one", async () => {
    expect(await run(api().empty({ input: {} }))).toEqual({});
    expect(await run(api().option({ input: null }))).toBeNull();
    expect(await run(api().option({ input: Label("") }))).toBe(Label(""));
    expect(await run(api().count({ input: Count(2n ** 64n - 1n) }))).toBe(2n ** 64n - 1n);
    expect(await run(api().nothing())).toBeUndefined();

    for (const input of TEXTS) expect(await run(api().text({ input }))).toBe(Label(input));
  });
});

const received = (numbers: Numbers, text: string, sort: Sort) => {
  const { a_f64: _, ...integers } = numbers;
  const others = { text, label: Label(text), count: Count(numbers.a_u64), sort };

  return {
    input: { ...integers, ...others, flag: numbers === LARGEST },
    answer: { ...others, flag: numbers === LARGEST, numbers: { ...numbers, a_f64: 0 } },
  };
};

describe("in a path and a query", () => {
  test("every scalar, brand and enum variant", async () => {
    const calls = [
      received(SMALLEST, "a b+c%20&d=e?f#g:é😀", "Ascending"),
      received(LARGEST, "!'()*~{sort}$&", "Descending"),
      received(LARGEST, "x", "type"),
    ];

    for (const { input, answer } of calls) {
      expect(await run(api().in_path(input))).toEqual(answer);
      expect(await run(api().in_query(input))).toEqual(answer);
    }

    const { input, answer } = received(SMALLEST, "", "type");

    expect(await run(api().in_query(input))).toEqual(answer);
  });

  test("options and lists", async () => {
    const none = { labels: [], sorts: [], bytes: [] };

    expect(await run(api().query_containers(none))).toEqual({
      ...none,
      option: null,
      option_sort: null,
      type: null,
    });
    const labels = TEXTS.map(Label);
    const sorts: ReadonlyArray<Sort> = ["type", "Ascending", "type"];

    const all = {
      option: "",
      option_sort: "Descending",
      labels,
      sorts,
      bytes: [0, 255],
      type: 7n,
    } as const;

    expect(await run(api().query_containers(all))).toEqual(all);
  });

  test("a lone surrogate is refused in a path, a query and a body", async () => {
    const { input } = received(LARGEST, "\ud800", "type");

    const failures = await Promise.all([
      failureOf(api().in_path(input)),
      failureOf(api().in_query(input)),
      failureOf(api().text({ input: "\ud800" })),
    ]);

    for (const failure of failures) {
      expect(failure).toMatchObject({ _tag: "TransportError", reason: "InvalidInput" });
    }
  });
});

describe("answers that are no value", () => {
  test("Missing is the error of the handler, not of a path parameter Blood cannot read", async () => {
    expect(await run(api().item({ id: 1n }))).toBe(1n);
    expect(await failureOf(api().item({ id: 0n }))).toMatchObject({ _tag: "Missing", status: 404 });

    const unreadable = await fetch(`${server.baseUrl}/api/items/abc`);

    expect(unreadable.status).toBe(404);
    expect(unreadable.headers.get("content-type")).toBe("application/problem+json");
    using proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => fetch(`${server.baseUrl}/api/items/abc`),
    });
    const call = WireTypesApi({ baseUrl: proxy.url.origin }).item({ id: 1n });

    expect(await failureOf(call)).toMatchObject({
      _tag: "TransportError",
      reason: "UnexpectedStatus",
      status: 404,
    });
  });

  test("only an object stands for a struct without fields", async () => {
    for (const body of ['"text"', "[]", "1"]) {
      using other = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response(body),
      });
      const call = WireTypesApi({ baseUrl: other.url.origin }).empty({ input: {} });

      expect(await failureOf(call)).toMatchObject({ reason: "InvalidAnswer" });
    }
  });

  test("NaN, which Blood writes as null, is a TransportError", async () => {
    expect(await failureOf(api().not_a_number())).toMatchObject({ reason: "InvalidAnswer" });
  });
});

test("every way a prefix and a path meet is served where the client calls it", async () => {
  const services = { NoPrefixApi, SlashPrefixApi, PlainPrefixApi, TrailingSlashApi, TwoSlashesApi };

  for (const [name, connect] of Object.entries(services)) {
    await using paths = await startServer("wire-types", name);

    for (const [method, call] of Object.entries(connect({ baseUrl: paths.baseUrl }))) {
      expect([name, method, await run(call())]).toEqual([name, method, true]);
    }
  }
});

test("a value in a path reaches its own operation, also when it is the text of another route", async () => {
  await using siblings = await startServer("wire-types", "SiblingsApi");
  const cases = SiblingsApi({ baseUrl: siblings.baseUrl });

  for (const id of ["1", "latest", "all", "draft", "LATEST", "%6Catest", "notes", "{id}"]) {
    expect(await run(cases.get_case({ id }))).toEqual({ operation: "get_case", values: [id] });
    expect(await run(cases.delete_case({ id }))).toEqual({
      operation: "delete_case",
      values: [id],
    });
    expect(await run(cases.get_new_note({ id }))).toEqual({
      operation: "get_new_note",
      values: [id],
    });

    for (const note of ["1", "new", "all"]) {
      expect(await run(cases.get_note({ id, note }))).toEqual({
        operation: "get_note",
        values: [id, note],
      });
      expect(await run(cases.get_any_note({ note }))).toEqual({
        operation: "get_any_note",
        values: [note],
      });
    }
  }

  // The digits of an escape have a second spelling when one of them is a letter.
  expect(await run(cases.get_name({ name: "é" }))).toEqual({
    operation: "get_name",
    values: ["é"],
  });
  expect(await failureOf(cases.get_name({ name: " " }))).toMatchObject({
    _tag: "TransportError",
    reason: "InvalidInput",
  });

  const fixed = [
    "get_latest",
    "get_escaped_latest",
    "delete_all",
    "post_draft",
    "get_space",
    "get_accent",
    "plain",
    "escaped",
  ] as const;

  for (const operation of fixed) {
    expect(await run(cases[operation]())).toEqual({ operation, values: [] });
  }
});

test("a value also avoids the literal text of the other services of its package", async () => {
  const paths: Array<string> = [];
  using shared = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: ({ url }) => {
      paths.push(new URL(url).pathname);

      return new Response();
    },
  });
  const { input } = received(LARGEST, "all", "type");

  await failureOf(WireTypesApi({ baseUrl: shared.url.origin }).in_path(input));
  expect(paths).toEqual([expect.stringMatching(/^\/api\/path\/%61ll\/all\//u)]);
});
