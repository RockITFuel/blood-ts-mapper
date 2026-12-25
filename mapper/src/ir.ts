import * as Schema from "effect/Schema";

/** The IR version this reader knows; `IR_VERSION` in extractor/ir.blood. */
export const IR_VERSION = 2;

const Span = Schema.Struct({
  file: Schema.Int,
  /** UTF-8 bytes, not UTF-16 code units. */
  start: Schema.Int,
  length: Schema.Int,
  line: Schema.Int,
  column: Schema.Int,
});

const ScalarName = Schema.Literals([
  "str",
  "bool",
  "u8",
  "u16",
  "u32",
  "u64",
  "i8",
  "i16",
  "i32",
  "i64",
  "f64",
]);

export type ScalarName = typeof ScalarName.Type;

export type TypeRef =
  | { readonly kind: "Unit" }
  | { readonly kind: "Scalar"; readonly name: ScalarName }
  | { readonly kind: "Named"; readonly name: string }
  | { readonly kind: "Option"; readonly items: readonly [TypeRef] }
  | { readonly kind: "List"; readonly items: readonly [TypeRef] }
  /** `Map<str, T>`: an object with any keys. */
  | { readonly kind: "Map"; readonly items: readonly [TypeRef] }
  /** Any JSON value. */
  | { readonly kind: "Json" };

const TypeRef: Schema.Codec<TypeRef> = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("Unit") }),
  Schema.Struct({ kind: Schema.Literal("Scalar"), name: ScalarName }),
  Schema.Struct({ kind: Schema.Literal("Named"), name: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("Option"),
    items: Schema.Tuple([Schema.suspend(() => TypeRef)]),
  }),
  Schema.Struct({
    kind: Schema.Literal("List"),
    items: Schema.Tuple([Schema.suspend(() => TypeRef)]),
  }),
  Schema.Struct({
    kind: Schema.Literal("Map"),
    items: Schema.Tuple([Schema.suspend(() => TypeRef)]),
  }),
  Schema.Struct({ kind: Schema.Literal("Json") }),
]);

const Field = Schema.Struct({
  name: Schema.String,
  wire: Schema.String,
  type: TypeRef,
  span: Span,
  type_span: Span,
});

const Variant = Schema.Struct({
  name: Schema.String,
  wire: Schema.String,
  /** In an untagged enum: the JSON is the value of the one field, without its name. */
  bare: Schema.Boolean,
  fields: Schema.Array(Field),
  span: Span,
});

const Shape = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("Struct"), fields: Schema.Array(Field) }),
  Schema.Struct({ kind: Schema.Literal("Brand"), inner: TypeRef, inner_span: Span }),
  /** Another name for any JSON. */
  Schema.Struct({ kind: Schema.Literal("Alias"), inner: TypeRef, inner_span: Span }),
  Schema.Struct({
    kind: Schema.Literal("Enum"),
    tag: Schema.String,
    /** Nothing in the JSON names the variant: the first one that fits is it. */
    untagged: Schema.Boolean,
    variants: Schema.Array(Variant),
  }),
]);

const TypeDecl = Schema.Struct({ name: Schema.String, span: Span, shape: Shape });

const ErrorDecl = Schema.Struct({
  name: Schema.String,
  status: Schema.Int,
  message_key: Schema.String,
  span: Span,
});

const Param = Schema.Struct({
  name: Schema.String,
  place: Schema.Literals(["Path", "Query", "Body"]),
  type: TypeRef,
  span: Span,
  type_span: Span,
});

const Method = Schema.Struct({
  name: Schema.String,
  http_method: Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: Schema.String,
  status: Schema.Int,
  params: Schema.Array(Param),
  output: TypeRef,
  output_span: Span,
  errors: Schema.Array(Schema.Struct({ name: Schema.String, span: Span })),
  span: Span,
});

const Service = Schema.Struct({ name: Schema.String, methods: Schema.Array(Method), span: Span });

const Diagnostic = Schema.Struct({ code: Schema.String, message: Schema.String, span: Span });

const Contract = Schema.Struct({
  version: Schema.Literal(IR_VERSION),
  files: Schema.Array(Schema.String),
  types: Schema.Array(TypeDecl),
  errors: Schema.Array(ErrorDecl),
  services: Schema.Array(Service),
  diagnostics: Schema.Array(Diagnostic),
});

export type Span = typeof Span.Type;

export type Field = typeof Field.Type;

export type Variant = typeof Variant.Type;

export type TypeDecl = typeof TypeDecl.Type;

export type ErrorDecl = typeof ErrorDecl.Type;

export type Param = typeof Param.Type;

export type Method = typeof Method.Type;

export type Service = typeof Service.Type;

export type ContractDiagnostic = typeof Diagnostic.Type;

export type Contract = typeof Contract.Type;

/** Refuses anything the emitter does not know, also an extra key, and names it. */
export const parseContract = Schema.decodeUnknownSync(Schema.fromJsonString(Contract), {
  onExcessProperty: "error",
});

/** The type directly inside `type`, if there is one. */
export const itemOf = (type: TypeRef): TypeRef | undefined =>
  "items" in type ? type.items[0] : undefined;

/** The declared type `type` names, also inside lists, maps and options. */
const nameIn = (type: TypeRef): string | undefined => {
  if (type.kind === "Named") return type.name;
  const item = itemOf(type);

  return item === undefined ? undefined : nameIn(item);
};

/** The declared types a declaration refers to. */
export const namesIn = ({ shape }: Pick<TypeDecl, "shape">): ReadonlyArray<string> => {
  if (shape.kind === "Brand" || shape.kind === "Alias") return [];

  const fields =
    shape.kind === "Struct" ? shape.fields : shape.variants.flatMap((variant) => variant.fields);

  return fields.flatMap(({ type }) => nameIn(type) ?? []);
};

/** The declared types a method takes, and the ones it answers. */
export const namesOf = ({ params, output }: Method) => ({
  sent: params.flatMap(({ type }) => nameIn(type) ?? []),
  answered: nameIn(output),
});

/**
 * The types a caller sends, and every type those hold. Blood reads a key with an `Option` that is
 * not there as `.None`, so in these the key may be left out. Blood always writes the key itself.
 */
export const sentTypes = ({
  types,
  services,
}: Pick<Contract, "types" | "services">): ReadonlySet<string> => {
  const byName = new Map(types.map((type) => [type.name, type]));

  const sent = new Set(
    services.flatMap(({ methods }) => methods.flatMap((method) => namesOf(method).sent)),
  );

  // A set iterates over what is added on the way, so this reaches every type a sent one holds.
  for (const name of sent) {
    const type = byName.get(name);

    if (type !== undefined) for (const inner of namesIn(type)) sent.add(inner);
  }

  return sent;
};
