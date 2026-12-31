# blood-ts-mapper

[![BloodPkg](https://bloodpkg.org/badge/rockitfuel/blood-ts-mapper.svg)](https://bloodpkg.org/pkg/rockitfuel/blood-ts-mapper/)

> [!WARNING]
> **Experimental AI slop — not production software.**
> This is an AI-generated experiment put online as-is in case anyone wants to waste some tokens exploring or building on it. Expect rough edges and no maintenance guarantees.

Import a [Blood](https://github.com/anomalyco/blood) API contract straight into TypeScript. No codegen: rename a field in the `.blood` file, and the next typecheck fails in the client that still uses the old name.

![Live VS Code demo: renaming a field to user in contract.blood immediately breaks consumer.ts and autocompletes row.user without saving or codegen](docs/demo.gif)

*Live VS Code demo (5.7 s — [MP4](docs/demo.mp4) · [Screenshot](docs/demo.png)): renaming `lost_energy_kwh` → `user` in `contract.blood` (left, unsaved) immediately flags `row.lost_energy_kwh` and autocompletes `(property) AlarmCase.user: bigint` in `consumer.ts` (right) via TypeScript 7.1 Content Mappers + `tsrs` LSP.*

```blood
@derive(std.Json, Eq, Show)
pub struct AlarmCase {
    pub id: AlarmCaseId,
    pub status: CaseStatus,
    pub lost_energy_kwh: u64,
}
```

```ts
import { AlarmCaseId, AlarmCasesApi } from "../../server/api.blood";

const api = AlarmCasesApi({ baseUrl: "http://127.0.0.1:8080" });

api.get({ id: AlarmCaseId("case-1") });
// Effect<AlarmCase, NotFound | Forbidden | TransportError>
```

Rename `lost_energy_kwh` to `lost_energy_mwh` in Blood, and run `tsc`:

```text
examples/client/src/consumer.ts(40,21): error TS2551: Property 'lost_energy_kwh' does not exist on type 'AlarmCase'. Did you mean 'lost_energy_mwh'?
```

It is a [content mapper](https://github.com/oxc-project/tsrs/blob/main/notes/contentmappers.md), a feature of TypeScript 7.1: the checker asks a small program for the TypeScript text of a file it cannot read itself. It works in `tsc`, `tsrs`, `bun check`, `@effect/tsgo`, type-aware Oxlint, VS Code and Zed.

This is an experiment, not a published package.

## Try it

You need [Bun](https://bun.sh) and [Blood](https://github.com/anomalyco/blood) 0.0.28.

```sh
bun install
bun run build            # builds the extractor and the example server with Blood
bun run example          # starts the Blood server and calls it from TypeScript
bun run example:broken   # renames a field in a copy, and shows the type error
```

If `blood` is not on your PATH, set `BLOOD` to the path of the binary.

| Folder | What it holds |
| --- | --- |
| [`examples/server`](examples/server) | an HTTP API in Blood: branded ids, a tagged enum, typed errors |
| [`examples/client`](examples/client) | a TypeScript client with Effect that imports it |
| [`examples/broken-field`](examples/broken-field) | the renamed field |
| [`extractor`](extractor) | the Blood library that reads Blood source and gives its contract as data |
| [`cli`](cli) | the program around it that the mapper runs, with JSON in and out |
| [`untagged`](untagged) | a Blood derive for enums whose variants have no name in the JSON |
| [`mapper`](mapper) | the content mapper, the Effect client, and the plugins for Vite and Bun |

## Live in your editor

Open these two files side by side, and rename a field on the left. The error on the right appears before you save.

- [`examples/server/contract.blood`](examples/server/contract.blood)
- [`examples/client/src/consumer.ts`](examples/client/src/consumer.ts)

The settings for VS Code and Zed are in the repository. [docs/EDITOR-DEMO.md](docs/EDITOR-DEMO.md) has the setup, with the Blood syntax highlighting.

## What you get

| Blood | TypeScript |
| --- | --- |
| `u64`, `i64` | `bigint`, with every digit |
| `u8` to `u32`, `i8` to `i32`, `f64` | `number`, checked at run time |
| `Option<T>` | `T \| null`; in what a caller sends, the key may be left out: `note?: T \| null` |
| `Map<str, T>` | `{ readonly [key: string]: T }` |
| `std.json.Value`, or a `str` with `@std.Json(raw: true)` | `Schema.Json` of Effect: any JSON, and not `unknown` |
| a `@std.Json(transparent: true)` struct | a branded type |
| a `@std.Json(tag: "kind")` enum | a union on `kind` |
| a `@derive(untagged.Union)` enum | a plain union: `{ min: number } \| string` |
| two or more services in one file | one client for each, with shared types |
| `fails { NotFound, Forbidden }` | typed errors for `Effect.catchTag` |

What the mapper cannot type exactly is an error at its place in the `.blood` file. It never becomes `any` or `unknown`. [docs/DETAILS.md](docs/DETAILS.md) lists what is supported and what is refused.

### Unions without a tag

`std.Json` always writes the name of a variant, or a tag. For JSON without either, derive `untagged.Union` from the package in [`untagged`](untagged):

```blood
@derive(untagged.Union, Eq, Show)
pub enum Filter {
    Range { min: u32, max: u32, unit: Option<str> }
    Everything
    @untagged.Union(bare: true) Text { value: str }
}
```

```ts
type Filter =
  | { readonly min: number; readonly max: number; readonly unit?: string | null }
  | "Everything"
  | string;
```

A `bare` variant is the value of its one field. Reading takes the first variant that fits, in the order of the source. So put the variant that asks for more first: after `Text`, which takes every string, `Everything` would never be read.

```sh
blood pkg add github:RockITFuel/blood-ts-mapper@v0.2.0 --path untagged --name untagged
```

Keep the name `untagged`: the mapper knows the derive by it.

## How it works

1. The checker starts `mapper/src/server.ts` and sends it the text of a `.blood` file.
2. The mapper gives the source of the package to the extractor. That is a native Blood program, built on the parser of the Blood compiler itself.
3. The mapper answers with a virtual TypeScript module and a position in the `.blood` file for every name. Hover, go to definition and errors therefore point at the Blood source. Nothing is written to disk.
   An edit runs the extractor for its own package only. The other packages of the project keep their contract, and an edit that changes no contract, such as a comment, leaves the other mapped files alone.
4. In a build, the Vite or Bun plugin turns the same contract into a small Effect client that decodes every answer.

## Use it in a project

```jsonc
// tsconfig.json
"contentMappers": [
  {
    "package": "blood-content-mapper",
    "extensions": [".blood"],
    "options": { "packages": ["../server"] }
  }
]
```

- **Check:** add `--runExternalCode` to `tsc`, `tsrs`, `bun check` or `effect-tsgo`.
- **Lint:** Oxlint does not take that flag. Set `TSRS_LINT_RUN_EXTERNAL_CODE=1` for `effect-tsgo --tsrs-lint oxlint`.
- **Run:** `plugins: [bloodVite()]` in Vite, or `Bun.plugin(bloodBun)` in a preload, both from `blood-content-mapper/plugin`.
- `blood-content-mapper` and `effect` must resolve from the folder of the `.blood` file, because the virtual module stands there.

## Use the extractor from Blood

The extractor is a Blood library of its own, `contract`. It needs no access: no files, no network.

```sh
blood pkg add github:RockITFuel/blood-ts-mapper@v0.2.0 --path extractor --name contract
blood check
```

```blood
/// The names of the HTTP services in one Blood source.
fn service_names(move source: str) -> Vec<str> {
    let found = contract.extract([contract.SourceFile { path: "api.blood", text: source }])
    found.services.map({ service => service.name.clone() })
}
```

## Checkers

`bun run matrix` runs every checker on the example, and again after the field is renamed.

| Checker | Version | Runs the mapper | Catches the mistake |
| --- | --- | --- | --- |
| `tsc` | 7.1.2 | yes | yes, TS2551 |
| `tsrs` | 7.1.0 | yes | yes, TS2551 |
| `bun check` | 1.5.0 | yes | yes, TS2551 |
| `effect-tsgo tsrs` | 0.79.0 | yes | yes, TS2551 |
| `effect-tsgo tsc` | 0.79.0 | yes | yes, TS2551 |
| `effect-tsgo --tsrs-lint oxlint` with `TSRS_LINT_RUN_EXTERNAL_CODE=1` | Oxlint 1.98.0 | yes | yes, a floating Effect from the Blood client |
| the same without the variable | Oxlint 1.98.0 | no: `tsconfig-error` | no |

`@effect/tsgo` 0.79.0 accepts Oxlint 1.97.0 and 1.98.0. `bun check` needs Bun 1.5; the matrix brings its own copy.

## Benchmarks

Milliseconds, median (lowest-highest). Apple M5 Pro, 18 cores, macOS, 2026-12-25. The machine was busy with other work, at a load of 40 to 45, so an idle machine should be faster. Compare columns rather than rows, and run it yourself for your own numbers.

**In the editor**, from an unsaved change to the new diagnostics in the client, over 200 changes (`bun run bench:editor`):

| Language server | `.blood` | the same types in `.ts` |
| --- | --- | --- |
| `tsrs --lsp` | 3 (1-17) | 2 (2-18) |
| `tsc --lsp` | 9 (3-74) | 10 (3-59) |

This is the time of the language server. What you see also includes the delay of the editor itself.

**On the command line**, 15 runs, each a new process (`bun run bench`). "Warm" has `--incremental` build info on disk:

| Checker | `.blood` cold | `.ts` cold | `.blood` warm | `.ts` warm |
| --- | --- | --- | --- | --- |
| `bun check` 1.5.0 | 171 (117-284) | 74 (49-131) | 186 (113-255) | 76 (45-103) |
| `tsc` 7.1.2 | 236 (160-375) | 134 (91-206) | 257 (173-479) | 141 (91-311) |
| `tsrs` 7.1.0 | 252 (167-385) | 109 (77-199) | 231 (142-323) | 99 (73-180) |
| `effect-tsgo tsrs` 0.79.0 | 346 (264-423) | 259 (194-540) | 468 (339-1537) | 340 (245-764) |
| `effect-tsgo tsc` 0.79.0 | 369 (221-542) | 280 (198-402) | 254 (214-317) | 187 (163-293) |
| Oxlint 1.98.0 with `--tsrs-lint` | 285 (237-371) | 208 (186-354) | - | - |

The mapper adds about 65 to 145 ms to a check. The extractor itself takes 5 ms (3-22). The example package has three files; a large package is not measured, and every changed text runs the extractor over the whole package again.

## Security

`--runExternalCode` starts the programs that `contentMappers` names, with the rights of whoever runs the check: you, your editor, or CI with its secrets. A pull request that changes the tsconfig, the mapper or its dependencies can run code at the first typecheck, before anyone has read it. The flag is off by default for that reason.

- Review the mapper and the `contentMappers` entries like CI scripts.
- Do not pass the flag in a job that checks untrusted branches and has secrets in its environment.
- The editor settings in this repository do the same as the flag. VS Code and Zed ask you to trust the folder first.

This mapper starts one native program, opens no network connection and writes no file. It reads the packages named in its options.

The example server believes two test headers about who is calling. That is a stand-in, not authentication. It listens on loopback only.

## Tests

```sh
bun test             # mapper, client, checkers and language servers
bun run test:blood   # blood check and blood test
bun run typecheck
```

118 TypeScript tests and 48 Blood tests pass on macOS (arm64) with Bun 1.4.2 and Blood 0.0.28, which `workspace.blood` pins. Windows is not tested.

## License

[MIT](LICENSE). `extractor/parser/vendor` is a copy of the parser of the Blood compiler, Copyright (c) 2026 Anomaly, also MIT; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). `scripts/vendor-parser.sh` lists the changes and makes the copy again.
