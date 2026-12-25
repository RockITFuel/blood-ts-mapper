/** What runs behind an imported `.blood` service: a small fetch client, driven by the contract IR. */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import type { ErrorDecl, Field, Method, Param, ScalarName, TypeDecl, TypeRef } from "./ir.ts";

export interface ClientOptions {
  /** Origin of the API, without the service's own prefix. */
  readonly baseUrl: string;
  /** Sent with every call, for example the caller's identity. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** An error the endpoint names in `fails`. `messageKey` comes from the contract, not from the wire. */
export interface DomainError<
  Tag extends string,
  Status extends number,
  MessageKey extends string,
> extends Error {
  readonly _tag: Tag;
  readonly status: Status;
  readonly messageKey: MessageKey;
}

/** Everything that is not an answer the contract describes. */
export class TransportError extends Data.TaggedError("TransportError")<{
  readonly reason: "InvalidInput" | "Network" | "UnexpectedStatus" | "InvalidAnswer";
  readonly status: number | null;
  readonly message: string;
}> {}

class ContractError extends Data.Error<{
  readonly _tag: string;
  readonly status: number;
  readonly messageKey: string;
}> {}

type WithoutSpans<Item> = Omit<Item, "span" | "type_span" | "output_span">;

type ClientMethod = Omit<WithoutSpans<Method>, "params" | "errors"> & {
  readonly params: ReadonlyArray<WithoutSpans<Param>>;
  readonly errors: ReadonlyArray<{ readonly name: string }>;
};

/** The IR of one service, as the plugin puts it in the bundle. */
export interface ServiceContract {
  readonly types: ReadonlyArray<WithoutSpans<TypeDecl>>;
  readonly errors: ReadonlyArray<WithoutSpans<ErrorDecl>>;
  readonly methods: ReadonlyArray<ClientMethod>;
  /** Every path of the package, since its services may share one server. */
  readonly paths: ReadonlyArray<string>;
}

/** Any JSON value, with a bigint where a number would lose digits. */
type Json =
  | string
  | number
  | bigint
  | boolean
  | null
  | ReadonlyArray<Json>
  /** A key with `undefined` is one the caller left out, and is not written. */
  | { readonly [key: string]: Json | undefined };

type Codec = Schema.Codec<unknown, Json>;

const Digits = Schema.Union([Schema.BigInt, Schema.Int]);

/** Blood does not read `-0` as an unsigned integer, and for a signed one it is 0; adding 0 drops the sign. */
const withoutNegativeZero = SchemaTransformation.transform<number, number>({
  decode: (value) => value + 0,
  encode: (value) => value + 0,
});

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum })).pipe(
    Schema.decodeTo(Schema.Int, withoutNegativeZero),
  );

const wideInteger = (minimum: bigint, maximum: bigint) =>
  Digits.pipe(
    Schema.decodeTo(
      Schema.BigInt.check(Schema.isBetweenBigInt({ minimum, maximum })),
      SchemaTransformation.transform<bigint, number | bigint>({
        decode: BigInt,
        encode: (value) => value,
      }),
    ),
  );

/**
 * A Blood `str` is UTF-8, which has no bytes for half a surrogate pair. Sent anyway, it would arrive
 * as U+FFFD, or stop `encodeURIComponent`.
 */
const isText = (value: string): boolean => !/\p{Surrogate}/u.test(value);

const NOT_TEXT = "a lone surrogate is not text";

const text = Schema.String.check(Schema.makeFilter((value) => isText(value) || NOT_TEXT));

/** The check is on the whole object: a check on the key would drop the keys that fail it. */
const mapOf = (item: Codec): Codec =>
  Schema.Record(Schema.String, item).check(
    Schema.makeFilter((value) => Object.keys(value).every(isText) || NOT_TEXT),
  );

const SCALARS: Readonly<Record<ScalarName, Codec>> = {
  str: text,
  bool: Schema.Boolean,
  u8: integer(0, 0xff),
  u16: integer(0, 0xffff),
  u32: integer(0, 0xffff_ffff),
  u64: wideInteger(0n, 2n ** 64n - 1n),
  i8: integer(-0x80, 0x7f),
  i16: integer(-0x8000, 0x7fff),
  i32: integer(-0x8000_0000, 0x7fff_ffff),
  i64: wideInteger(-(2n ** 63n), 2n ** 63n - 1n),
  // std.Json writes NaN and infinity as null, which this refuses.
  f64: Schema.Finite,
};

type NoFields = Readonly<Record<string, never>>;

const AnyObject = Schema.declare(
  (value): value is NoFields =>
    typeof value === "object" && value !== null && !Array.isArray(value),
);

/**
 * A struct without fields. `Schema.Struct({})` would let every value but null through. Keys the
 * contract does not know are dropped, as in every other struct.
 */
const EmptyObject: Codec = AnyObject.pipe(
  Schema.decodeTo(
    AnyObject,
    SchemaTransformation.transform<NoFields, NoFields>({
      decode: () => ({}),
      encode: () => ({}),
    }),
  ),
);

/**
 * One schema per named type, made once and looked up lazily, so a type may contain itself. What is
 * sent may leave out the key of an `Option`; Blood writes every key, so an answer without one is wrong.
 */
const schemasOf = (types: ServiceContract["types"], direction: "sent" | "answered") => {
  const made = new Map<string, Codec>();

  const named = (name: string): Codec => {
    const schema = made.get(name);

    if (schema === undefined) throw new Error(`type ${name} is not in the contract`);

    return schema;
  };

  const refer = (type: TypeRef): Codec => {
    switch (type.kind) {
      case "Unit":
        throw new Error("`()` has no JSON value");
      case "Scalar":
        return SCALARS[type.name];
      case "Named":
        return Schema.suspend(() => named(type.name));
      case "Option":
        return Schema.NullOr(refer(type.items[0]));
      case "List":
        return Schema.Array(refer(type.items[0]));
      case "Map":
        return mapOf(refer(type.items[0]));
      case "Json":
        return Schema.Json;
    }
  };

  const struct = (fields: ReadonlyArray<Pick<Field, "wire" | "type">>) =>
    Object.fromEntries(
      fields.map(({ wire, type }) => [
        wire,
        direction === "sent" && type.kind === "Option"
          ? Schema.optional(refer(type))
          : refer(type),
      ]),
    );

  for (const { name, shape } of types) {
    switch (shape.kind) {
      case "Brand":
      case "Alias":
        made.set(name, refer(shape.inner));
        break;
      case "Struct":
        made.set(
          name,
          shape.fields.length === 0 ? EmptyObject : Schema.Struct(struct(shape.fields)),
        );
        break;
      case "Enum":
        made.set(
          name,
          Schema.Union(
            shape.variants.map(({ wire, bare, fields }) => {
              if (shape.tag !== "") {
                return Schema.Struct({ [shape.tag]: Schema.Literal(wire), ...struct(fields) });
              }

              const [first] = fields;

              if (first === undefined) return Schema.Literal(wire);

              if (bare) return refer(first.type);

              return shape.untagged
                ? Schema.Struct(struct(fields))
                : Schema.Struct({ [wire]: Schema.Struct(struct(fields)) });
            }),
          ),
        );
    }
  }

  return refer;
};

/** Reads JSON without rounding: an integer a number cannot hold becomes a bigint. */
const parseJson = (text: string): Json =>
  JSON.parse(text, (_key, value, context?: { readonly source?: string }) =>
    typeof value === "number" &&
    !Number.isSafeInteger(value) &&
    /^-?\d+$/u.test(context?.source ?? "")
      ? BigInt(context?.source ?? "")
      : value,
  );

/** Writes a bigint as a bare number, as Blood reads a u64, and keeps the sign of -0. */
const writeJson = (value: Json): string => {
  if (typeof value === "bigint") return value.toString();

  if (Object.is(value, -0)) return "-0";

  if (value === null || typeof value !== "object") return JSON.stringify(value);

  if (Array.isArray(value)) return `[${value.map(writeJson).join(",")}]`;

  return `{${Object.entries(value)
    .flatMap(([key, item]) =>
      item === undefined ? [] : [`${JSON.stringify(key)}:${writeJson(item)}`],
    )
    .join(",")}}`;
};

const failure = (
  reason: TransportError["reason"],
  message: string,
  status: number | null = null,
): TransportError => new TransportError({ reason, status, message });

const Problem = Schema.fromJsonString(
  Schema.Struct({ status: Schema.Int, detail: Schema.optional(Schema.String) }),
);

const readProblem = Schema.decodeUnknownOption(Problem);

type Input = Readonly<Record<string, unknown>>;

/**
 * The error the answer stands for: only one the endpoint names, and only from the endpoint.
 *
 * The status and the content type do not say who answered: `@derive(http.Api)` also sends a 404
 * problem for a path parameter it cannot read. Its own problems always carry a `detail`; an error
 * from `fails` is written as `title` and `status` alone. An unknown route is a plain-text 404.
 */
const domainError = (
  contract: ServiceContract,
  method: ClientMethod,
  response: Response,
  text: string,
): ContractError | undefined => {
  const problem = readProblem(text);

  const isHandlerAnswer =
    response.headers.get("content-type") === "application/problem+json" &&
    problem._tag === "Some" &&
    problem.value.status === response.status &&
    problem.value.detail === undefined;

  const known = contract.errors.find(
    ({ name, status }) =>
      status === response.status && method.errors.some((error) => error.name === name),
  );

  return isHandlerAnswer && known !== undefined
    ? new ContractError({ _tag: known.name, status: known.status, messageKey: known.message_key })
    : undefined;
};

/** Text for a path or a query, which hold scalars and names of variants only. */
const plainText = (value: Json): string => (typeof value === "string" ? value : writeJson(value));

/**
 * `segment` in a spelling that no route of the server has as literal text, or nothing when each one
 * is taken. Blood prefers a literal segment over a `{param}` and compares it before decoding, so
 * `/cases/all` can be another operation than `/cases/{id}`, while `/cases/%61ll` is always the
 * `{id}` route with the value `all`.
 */
const paramSegment = (segment: string, literals: ReadonlySet<string>): string | undefined => {
  if (!literals.has(segment)) return segment;
  const parts: ReadonlyArray<string> = segment.match(/%[\dA-F]{2}|./gu) ?? [];

  const spellings = parts.map((part, at) => {
    // The hex digits of an escape may be lower case; any other character has an escape.
    const other =
      part.length === 3 ? part.toLowerCase() : `%${part.charCodeAt(0).toString(16).toUpperCase()}`;

    return parts.with(at, other).join("");
  });

  return spellings.find((spelling) => !literals.has(spelling));
};

/** The literal texts any path has at the place where `path` has `{name}`. */
const literalsAt = (
  paths: ReadonlyArray<string>,
  path: string,
  name: string,
): ReadonlySet<string> => {
  const at = path.split("/").indexOf(`{${name}}`);

  // A method that is not at this path counts too: Blood then answers 405 and tries no other route.
  return new Set(paths.map((other) => other.split("/")[at] ?? ""));
};

type SchemaOf = (type: TypeRef) => Codec;

const callMethod = (
  contract: ServiceContract,
  method: ClientMethod,
  schemas: { readonly sent: SchemaOf; readonly answered: SchemaOf },
  options: ClientOptions,
) => {
  const params = method.params.map((param) => ({
    ...param,
    encode: Schema.encodeUnknownEffect(schemas.sent(param.type)),
    literals: literalsAt(contract.paths, method.path, param.name),
  }));

  const decode =
    method.output.kind === "Unit" ? undefined : Schema.decodeUnknownEffect(schemas.answered(method.output));

  const buildRequest = Effect.fn(function* (input: Input) {
    let path = method.path;
    let body: string | undefined;
    const query = new URLSearchParams();

    for (const { name, place, type, encode, literals } of params) {
      const given =
        place === "Query" && type.kind === "Option" ? (input[name] ?? null) : input[name];

      const value = yield* encode(given).pipe(
        Effect.mapError((issue) => failure("InvalidInput", `${name}: ${issue.message}`)),
      );

      if (place === "Body") {
        body = writeJson(value);
      } else if (place === "Path") {
        const segment = plainText(value);

        // A URL parser folds these segments away, so the call would reach another route.
        if (segment === "" || segment === "." || segment === "..") {
          return yield* failure("InvalidInput", `${name}: "${segment}" cannot be a path segment`);
        }

        const sent = paramSegment(encodeURIComponent(segment), literals);

        if (sent === undefined) {
          return yield* failure(
            "InvalidInput",
            `${name}: "${segment}" is the path of another route`,
          );
        }

        path = path.replace(`{${name}}`, () => sent);
      } else {
        const items = type.kind === "List" && Array.isArray(value) ? value : [value];

        for (const item of items) if (item !== null) query.append(name, plainText(item));
      }
    }

    const search = query.size === 0 ? "" : `?${query}`;

    return { url: `${options.baseUrl}${path}${search}`, body };
  });

  const headers = { ...options.headers };

  if (params.some(({ place }) => place === "Body")) headers["content-type"] = "application/json";

  return Effect.fn(`blood.${method.name}`)(function* (input: Input = {}) {
    const { url, body } = yield* buildRequest(input);

    const { response, text } = yield* Effect.tryPromise({
      try: async (signal) => {
        const answer = await fetch(url, {
          method: method.http_method,
          headers,
          body: body ?? null,
          signal,
        });

        return { response: answer, text: await answer.text() };
      },
      catch: (cause) => failure("Network", String(cause)),
    });

    if (response.status !== method.status) {
      return yield* (
        domainError(contract, method, response, text) ??
          failure("UnexpectedStatus", `${method.name} answered ${response.status}`, response.status)
      );
    }

    if (decode === undefined) return;

    return yield* Effect.try({
      try: () => parseJson(text),
      catch: (cause) => failure("InvalidAnswer", String(cause), response.status),
    }).pipe(
      Effect.flatMap((json) =>
        decode(json).pipe(
          Effect.mapError((issue) => failure("InvalidAnswer", issue.message, response.status)),
        ),
      ),
    );
  });
};

/** One function per method of the service. The virtual module gives each its exact type. */
export const makeClient = (contract: ServiceContract, options: ClientOptions) => {
  const schemas = {
    sent: schemasOf(contract.types, "sent"),
    answered: schemasOf(contract.types, "answered"),
  };

  return Object.fromEntries(
    contract.methods.map((method) => [
      method.name,
      callMethod(contract, method, schemas, options),
    ]),
  );
};
