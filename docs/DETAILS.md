# Details

What the mapper reads, what it refuses, and why. The [README](../README.md) has the short version.

## How the contract is read

- The syntax tree comes from the parser of the Blood compiler, copied into `extractor/parser/vendor` (MIT). `scripts/vendor-parser.sh` makes the copy, with three mechanical changes that it lists.
- `extractor/read_source.blood` takes the declarations from that tree. The tree has no place for the name of a field, a variant or a parameter, so those come from the tokens of the same lexer.
- The extractor reads JSON on standard input and writes the contract as JSON on standard output. It opens no file, so it can read the text of a file that is not saved yet.
- A contract follows the files of its own package. `mapper/src/sources.ts` reads them, and `extract.ts` keeps the last contracts of each package by the hash of those files, so an edit in one package runs the extractor for that one alone.
- `contractHash` is the hash of what a contract says: white space, comments, the order of services and methods, and the folder on the disk do not change it. The mapper gives it to the checker as the identity of the project, so the checker keeps its transforms of the other files when only the layout of one has changed.
- `test/contract.test.ts` compares the extractor with `contract()`, which `@derive(http.Api)` generates: operation, method, path, status, answer type and errors are equal for all endpoints of the ten services in `examples/server/` and `test/wire-types/`.
- A name is looked up as the compiler does it: in the own namespace, then from the root, then in the standard library.

## What Blood puts on the wire

Checked against the servers in `examples/server` and `test/wire-types`, built with Blood 0.0.22:

| Blood | JSON | TypeScript |
| --- | --- | --- |
| `u64`, `i64` | a bare number with all digits: `18446744073709551615` | `bigint` |
| `u8` to `u32`, `i8` to `i32` | a number | `number`, range checked; `-0` is sent as `0`, because Blood answers 422 to `-0` for an unsigned integer |
| `f64` | a number; NaN and infinity become `null` | `number`; the client refuses the `null`, and keeps the sign of `-0` |
| struct without fields | `{}`; any other JSON gets a 422 | `Readonly<Record<string, never>>` |
| `Option<T>` in an answer | the value or `null`, the key is always there | `T \| null`; the client refuses an answer without the key |
| `Option<T>` in what is sent | the same, and a key that is not there is `.None` | `T \| null`, and the key may be left out or `undefined` |
| `Map<str, T>` | an object with any keys | `{ readonly [key: string]: T }` |
| `std.json.Value`; a `str` field with `@std.Json(raw: true)` | any JSON value, `null` too | `Json` of `effect/Schema` |
| `@std.Json(transparent)` struct over any JSON | the value itself | another name for `Json`, without a brand |
| `Option<Option<T>>` | `null` for both `.None` and `.Some(.None)` | refused |
| `r#type` | the key `type`; decoding `r#type` fails | `type` |
| `@std.Json(transparent)` struct | its one field, bare | a branded type, `effect/Brand` |
| struct with one field, not transparent | `{"value": ".."}` | an interface, not branded |
| unit variant | `"Open"` | `"Open"` |
| variant with data, no tag | `{"Data":{"n":1}}` | an object with that one key |
| `@std.Json(tag: "kind")` enum | `{"kind":"Opened","at":1}` | a union on `kind` |
| `@derive(untagged.Union)` enum | `{"n":1}` for a variant with fields, `"Open"` for one without, the value of its one field for a `bare` one | a plain union |

- `JSON.parse` rounds a large `u64`. The client reads the digits through the source text that `JSON.parse` gives its reviver. A runtime without that feature gets a `TransportError`, because the decoder refuses an unsafe integer. That case is not tested.
- A type that is both sent and answered has one TypeScript type, with the `Option` keys optional. The client still refuses an answer without such a key.
- An integer past 2^53 inside any JSON is a `TransportError`: `Json` has no `bigint`, and the client does not round it silently. Give such a field a type of its own.
- `std.Json` in Blood 0.0.22 has no untagged form and refuses the attribute, so `untagged.Union` is a deriver of its own in `untagged/`. It writes `impl std.Json`. Both sides take the first variant that fits, and skip a key it does not know: with `{ a: Option<str> }` first, every object fits. Variants that overlap and hold the enum again are each tried at every level, so keep those apart.
- A `u64` sent as a JSON string is refused by Blood, so the client writes a bare number.
- A derived error answer is `{"title":"Not Found","status":404}`. The fields of the error, `message_key` included, never reach the wire. The client tells errors apart by status alone and takes `messageKey` from the contract.
- Neither the status nor the content type says who answered. The 404 of an unknown route is `text/plain`, but a path parameter that Blood cannot read also gets a 404 as `application/problem+json`: `/api/items/abc` answers `{"title":"Not Found","status":404,"detail":"expected u64"}`. In the pkg/http source of 0.0.19 its own problems always carry a `detail`, and an error from `fails` never does. The client takes a problem without `detail` as the domain error and everything else as `TransportError`. This rests on the source of that release, not on a documented promise. A proxy that writes its own problem without `detail` would still look like the handler.
- In a path or a query, Blood reads an enum with `http.ParamValue`: the variant's name, or that name in lower case. It ignores `@std.Json`, so an enum with a JSON tag or rename has two spellings and is refused there.
- A prefix and a path are joined as pkg/http does: `/api/` and `/nums` give `/api/nums`, `/v1` and `/` give `/v1`. The router compares bytes and does not decode a literal segment:
  - `/%41` is served as `/%41` and not as `/A`. `fetch` keeps an escape as it is, so such a path is supported.
  - `/é` is listed by `contract()`, but Blood answers 400 to the raw bytes, and to the `/%C3%A9` that `fetch` makes of it 404. Refused.
  - `//a` gets a 200 from Blood, but Bun's `fetch` sends `/a` for it. Refused.
  - `%2F` in a path gets a 400, and so does a `%` without two hex digits. Refused.
- A literal segment goes before a `{param}`, and the method is looked at after that: with `DELETE /cases/{id}` beside `DELETE /cases/all`, the id `all` would delete everything, and with `POST /cases/draft` a `GET` for the id `draft` gets a 405. The client writes one character of such a value as an escape: `/cases/%61ll` reaches `/cases/{id}` with `all`. It looks at the paths of all services in the package. When every spelling is taken (`/names/{name}` beside `/names/%20`, for the name of one space), the call fails with `InvalidInput`.
- A `str` with a lone surrogate has no UTF-8 form. The client refuses it in a path, a query and a body.
- `pkg/http` answers 400 and 422 itself for bad input, so a domain error with one of those statuses is refused.
- An id with a `/` gets a 400 from the Blood router, and one with a space at the end, a backslash or a control character a 404 in plain text. The client reports both as `TransportError`. The client refuses `""`, `"."` and `".."` as path values, because a URL parser would send the call to another route.

## What is supported and what is refused

| Case | Result | Reason |
| --- | --- | --- |
| every scalar at its limits, in a body, a path and a query (`f64` in a body only) | passed | calls to the server of `test/wire-types/` |
| `Map<str, T>`, also nested, over options and over itself, with the keys `""`, `__proto__` and `constructor` | passed | the same |
| any JSON as a field, a body and an answer | passed | the same |
| an untagged enum with `bare` variants, in lists, maps and options | passed | the same |
| two services in one file that share types and a method name | passed | the same |
| an `Option` that is left out, in a struct, a variant and a map | passed | the same |
| `Vec` and `Option` in every combination but `Option<Option<T>>` | passed | the same |
| unit enum, tagged and untagged union, renamed variant, `Hollow {}`, transparent brand, empty struct | passed | the same |
| fields `constructor`, `__proto__`, `default`, `delete`, `r#type`, `"héé x-y"`; a method `constructor` or `delete` | passed | the same |
| prefixes none, `/`, `/v1`, `/v2/`, `/v3//` with paths `/`, `/items`, `/items/`, and `//double` under `/v2/` | passed | equal to `contract()`, and each path is called |
| `/%41`, `/%C3%A9`, `/a%20b` as a literal path | passed | `fetch` sends the escape as it is, and Blood compares it as it is |
| a value that is also the literal text of another route, with several parameters, methods and services | passed | calls to the server of `test/wire-types/`; see above |
| `r#type` | passed | `type` in TypeScript, position of `r#type` |
| types in another file than the service | passed | the virtual module imports the other `.blood` file |
| fields separated by line breaks, CRLF, a default value, `rename` | passed | extractor tests |
| a struct or enum that contains itself through `Vec` | passed | calls to the server of `test/wire-types/` |
| a default over several lines, as `"""` or an expression | passed | extractor test |
| brackets and quotes in an interpolation, a generic call as a default, a function type, a tuple: anywhere outside the contract | passed | extractor tests, and `tsc`, `tsrs`, Bun and Vite on one package |
| one name in the own and in an outer namespace | passed | the own one, as Blood picks |
| non-ASCII text before the place, also on the same line | passed | the checker prints the right UTF-16 column |
| renamed field, changed type, `Option`, removed error, removed method, new variant, other brand | typecheck fails | eight break tests, each on `tsc` and `tsrs`, with the TS code and position |
| two operations, fields or parameters with one name | refused | Blood's parser |
| two fields with one JSON key through `rename` | refused | TypeScript's own TS2300, shown at the `.blood` line |
| `Set`, `f32`, tuple, array, `http.Request` | refused | no mapping; the message names the type |
| `Map` with another key than `str` | refused | a key in JSON is text |
| `raw` on another type than `str` | refused | Blood refuses it too |
| a `bare` variant without exactly one field; `@std.Json` on an untagged enum | refused | it would have no JSON, or another one than the source says |
| a key of a map with a lone surrogate | `InvalidInput` | it has no UTF-8 form |
| `Option<Option<T>>` | refused | both empty forms are `null` |
| refined type, generic struct | refused | only a plain struct or enum is supported |
| type without `@derive(std.Json)`, also when it has `@derive impl std.Json for T;` instead | refused | its JSON shape is not known |
| variant with unnamed fields | refused | std.Json keys them `"0"`, `"1"` |
| `flatten`, `omit_empty`, `rename_all` | refused | they change the JSON; the message names the key |
| `std.NotFound` in `fails` | refused | not a type of this package |
| two errors with one status in one method | refused | nothing on the wire tells them apart |
| error with status 422, or a status that is not one number | refused | see above |
| wildcard path, `@http.headers`, a path in a constant, no route attribute | refused | not supported by the client |
| answer of type `str` | refused | plain text, not JSON |
| struct as a query parameter | refused | not a parameter value |
| one struct as an answer and as an error | refused | the client gives an error `_tag`, `status` and `messageKey`, and an answer its fields |
| two reached types, errors or services with one short name, also across namespaces | refused | one TypeScript name, and for errors one `_tag`; reported at each declaration |
| a name that fits two declarations (`struct b.Part` beside `namespace a.b`) | refused | the mapper does not guess |
| a type named `string`, `ReadonlyArray`, `class` and the like | refused | TypeScript or the virtual module uses the name |
| any JSON in a path or a query | refused | it is not one value |
| enum with a JSON tag or rename in a path or a query | refused | `http.ParamValue` reads another text |
| hand-written `impl http.ParamValue` | refused | its body is not read |
| `f64` in a path or a query | refused | `http.ParamValue` has no `f64` |
| `@http.body` on GET, any `HEAD` route | refused | `fetch` sends no body with GET or HEAD |
| literal path that `fetch` changes or Blood does not serve: `/é`, `/a/../b`, `/%2e%2E`, `//a`, `/x%2Fy`, `/%zz` | refused | see above |
| success status outside 200 to 399 | refused | it would look like an error |
| type nested 32 levels or deeper in a contract | refused | a fixed limit |
| types, expressions or patterns nested 128 levels or deeper, anywhere | refused | the limit of Blood's parser |
| `src`, `batches` or `unloaded` in `package.blood` | refused | the mapper could read a file Blood does not load |
| a file Blood's parser refuses | refused | one diagnostic at the place the parser names; for an open bracket that is where it opens. Other refusals of the package wait until the file can be read |
| an operation with type parameters | refused | a contract holds one shape per operation |
| answer that is not JSON, misses a field, or has a wrong type | `TransportError` | the client decodes with Effect Schema |
| server that is down | `TransportError`, `Network` | |
| IR with an unknown version, key or scalar | refused | the reader validates the IR and says where |

Also refused by the code, without a test of its own: `Vec<u8>` as an answer, `@http.cookies`, `form`, `raw_body`, `query_params`, `query_struct`, `mount`, `last_wins`, the route keys `encoding` and `kind`, `OPTIONS` and `QUERY` routes, enum errors, and every other `@std.Json` key.

## Limits

- A type of another package is refused, also of one in the same workspace.
- The mapper does not type-check Blood. A file that `blood check` refuses can still produce types.
- `messageKey` is the default in the source. A handler that builds the error with another key goes unnoticed.
- For one check the editor text of the open file is used, and the other files of the package come from disk.
- A check reports a refusal in a file the consumer does not import, because the virtual module imports every file with a refusal. So `tsc`, Bun and Vite agree.
- When a mapper reports a diagnostic, `tsc` prints that one and holds back the type errors of the consumer.
- After a broken message or an unknown method the mapper answers with the JSON-RPC error code and goes on. Without a `Content-Length` it cannot find the next message, so it answers once and stops.
- A JSON-RPC error from a mapper is shown as "failed to transform this file" without its message. This mapper returns its failures as diagnostics instead.
- The virtual module imports `effect` and `blood-content-mapper/client`. Both must resolve from the folder of the `.blood` file.


A content mapper cannot:

- work without `--runExternalCode`, or in a checker without the feature;
- ask the checker something: it sees text, not types;
- make the import run: Vite and Bun need the plugin;
- see a deployed server. It compares the client with the source in the checkout, and a client built last week can still meet a newer API. The decoder catches that at run time.
