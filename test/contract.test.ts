import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Match from "effect/Match";

import { extractContract } from "../mapper/src/extract.ts";
import { parseContract, type TypeRef } from "../mapper/src/ir.ts";
import { ROOT } from "./programs.ts";

/** A type in Blood's notation, as `EndpointContract.response_type` spells it. */
const bloodText = (type: TypeRef): string =>
  Match.value(type).pipe(
    Match.discriminatorsExhaustive("kind")({
      Unit: () => "()",
      Scalar: ({ name }) => name,
      Named: ({ name }) => name,
      Option: ({ items: [item] }) => `Option<${bloodText(item)}>`,
      List: ({ items: [item] }) => `Vec<${bloodText(item)}>`,
      Map: ({ items: [item] }) => `Map<str, ${bloodText(item)}>`,
      // `EndpointContract` spells a type by its short name.
      Json: () => "Value",
    }),
  );

const sorted = (names: ReadonlyArray<string>): string => names.toSorted().join(",");

const services = [
  { program: "alarm-cases", folder: "examples/server", service: "AlarmCasesApi" },
  ...[
    "WireTypesApi",
    "NoPrefixApi",
    "SlashPrefixApi",
    "PlainPrefixApi",
    "TrailingSlashApi",
    "TwoSlashesApi",
    "SiblingsApi",
    "CatalogApi",
    "SearchApi",
  ].map((service) => ({ program: "wire-types", folder: "test/wire-types", service })),
];

test.each(services)(
  "the extractor and @derive(http.Api) read the same endpoints of $service",
  ({ program, folder, service }) => {
    const { diagnostics, services: found } = extractContract(join(ROOT, folder));

    const extracted = found
      .filter(({ name }) => name === service)
      .flatMap(({ methods }) =>
        methods.map((method) =>
          [
            method.name,
            method.http_method,
            method.path,
            method.status,
            bloodText(method.output),
            sorted(method.errors.map(({ name }) => name)),
          ].join("|"),
        ),
      );

    const derived = Bun.spawnSync([join(ROOT, "out", program), "contract", service])
      .stdout.toString()
      .trim()
      .split("\n")
      .map((line) => line.replace(/[^|]*$/u, (errors) => sorted(errors.split(","))));

    expect(diagnostics).toEqual([]);
    expect(extracted).toEqual(derived);
  },
);

test("a package that chooses its own files is refused", async () => {
  const folder = await mkdtemp(join(tmpdir(), "blood-files-"));

  try {
    await writeFile(join(folder, "package.blood"), 'Package {\n    unloaded: ["old.blood"]\n}\n');
    expect(() => extractContract(folder)).toThrow("`unloaded` in");
  } finally {
    await rm(folder, { recursive: true });
  }
});

test("an IR the reader does not know is refused, and the message says where", () => {
  const contract = {
    version: 2,
    files: [],
    types: [],
    errors: [],
    services: [],
    diagnostics: [],
  };

  expect(parseContract(JSON.stringify(contract)).services).toEqual([]);
  expect(() => parseContract(JSON.stringify({ ...contract, version: 1 }))).toThrow("version");
  expect(() => parseContract(JSON.stringify({ ...contract, streams: [] }))).toThrow("streams");
  const span = { file: 0, start: 0, length: 0, line: 1, column: 1 };
  const shape = { kind: "Brand", inner: { kind: "Scalar", name: "u128" }, inner_span: span };

  expect(() =>
    parseContract(JSON.stringify({ ...contract, types: [{ name: "Big", span, shape }] })),
  ).toThrow('["types"][0]["shape"]["inner"]["name"]');
});
