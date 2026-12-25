import { dirname, relative } from "node:path";

import * as Match from "effect/Match";

import {
  type Contract,
  type ErrorDecl,
  type Field,
  type Method,
  namesIn,
  namesOf,
  sentTypes,
  type Service,
  type Span,
  type TypeDecl,
  type TypeRef,
} from "./ir.ts";
import { withoutSpans } from "./sources.ts";

/** `[virtualStart, virtualLength, originalStart, originalLength, kind]`, in UTF-8 bytes. */
export type Mapping = readonly [number, number, number, number, 0 | 1 | 2];

/** The mapping kinds of the content mapper protocol. */
const VERBATIM = 0;

const ATOM = 1;

const ALIAS = 2;

export interface VirtualModule {
  readonly text: string;
  readonly mappings: ReadonlyArray<Mapping>;
}

/** Builds the virtual text and notes which parts stand for which `.blood` text. */
class ModuleText {
  text = "";
  readonly mappings: Array<Mapping> = [];
  private length = 0;
  private readonly source: Buffer;

  constructor(source: string) {
    this.source = Buffer.from(source);
  }

  add(text: string): void {
    this.text += text;
    this.length += Buffer.byteLength(text);
  }

  /** A name: the same entity on both sides, also when the spelling differs, as with `r#type`. */
  name(text: string, span: Span): void {
    this.mapped(text, span, ALIAS);
  }

  /** A type: another notation for the same thing, so only the whole of it maps. */
  type(text: string, span: Span): void {
    this.mapped(text, span, ATOM);
  }

  private mapped(text: string, span: Span, otherwise: 1 | 2): void {
    const original = this.source.toString("utf8", span.start, span.start + span.length);
    const kind = original === text ? VERBATIM : otherwise;

    this.mappings.push([this.length, Buffer.byteLength(text), span.start, span.length, kind]);
    this.add(text);
  }
}

/** The part of a contract that is declared in one file. */
export interface FileContract {
  readonly types: ReadonlyArray<TypeDecl>;
  readonly errors: ReadonlyArray<ErrorDecl>;
  readonly services: ReadonlyArray<Service>;
  /** Import paths of the other files of the package that declare something of the contract. */
  readonly siblings: ReadonlyArray<{
    readonly path: string;
    readonly names: ReadonlyArray<string>;
  }>;
}

const importPath = (from: string, to: string): string => {
  const step = relative(dirname(from), to);

  return step.startsWith(".") ? step : `./${step}`;
};

export const fileContract = (contract: Contract, file: string): FileContract => {
  const index = contract.files.indexOf(file);
  const declared = [...contract.types, ...contract.errors];

  const siblings = contract.files.flatMap((path, at) => {
    const names = declared.flatMap((item) => (item.span.file === at ? [item.name] : []));

    if (at === index || names.length === 0) return [];

    return [{ path: importPath(file, path), names }];
  });

  return {
    types: contract.types.filter((item) => item.span.file === index),
    errors: contract.errors.filter((item) => item.span.file === index),
    services: contract.services.filter((item) => item.span.file === index),
    siblings,
  };
};

const CLIENT = '"blood-content-mapper/client"';

/** The names a file's declarations refer to. */
const usedNames = ({
  types,
  services,
}: Pick<FileContract, "types" | "services">): ReadonlySet<string> => {
  const used = new Set(types.flatMap(namesIn));

  for (const method of services.flatMap((service) => service.methods)) {
    const { sent, answered } = namesOf(method);

    for (const name of sent) used.add(name);

    if (answered !== undefined) used.add(answered);

    for (const error of method.errors) used.add(error.name);
  }

  return used;
};

const SCALARS = {
  str: "string",
  bool: "boolean",
  u8: "number",
  u16: "number",
  u32: "number",
  // Blood writes these as bare JSON numbers up to 2^64, which a TypeScript number cannot hold.
  u64: "bigint",
  i8: "number",
  i16: "number",
  i32: "number",
  i64: "bigint",
  f64: "number",
} as const;

const typeText = (type: TypeRef): string =>
  Match.value(type).pipe(
    Match.discriminatorsExhaustive("kind")({
      Unit: () => "void",
      Scalar: ({ name }) => SCALARS[name],
      Named: ({ name }) => name,
      Option: ({ items: [item] }) => `${typeText(item)} | null`,
      List: ({ items: [item] }) => `ReadonlyArray<${typeText(item)}>`,
      // Not `Record<string, T>`: a type alias may contain itself through an index signature only.
      Map: ({ items: [item] }) => `{ readonly [key: string]: ${typeText(item)} }`,
      Json: () => "$Json",
    }),
  );

/** `isSent`: a caller makes these, and may leave out an `Option`. */
const addFields = (out: ModuleText, fields: ReadonlyArray<Field>, isSent: boolean): void => {
  for (const field of fields) {
    out.add(" readonly ");
    addKey(out, field.wire, field.span);
    out.add(isSent && field.type.kind === "Option" ? "?: " : ": ");
    out.type(typeText(field.type), field.type_span);
    out.add(";");
  }
};

const keyText = (name: string): string =>
  /^[A-Za-z_$][\w$]*$/u.test(name) ? name : JSON.stringify(name);

const addKey = (out: ModuleText, name: string, span: Span): void => {
  out.name(keyText(name), span);
};

const addType = (out: ModuleText, { name, span, shape }: TypeDecl, isSent: boolean): void => {
  switch (shape.kind) {
    case "Brand": {
      const inner = typeText(shape.inner);

      out.add("export type ");
      out.name(name, span);
      out.add(" = ");
      out.type(inner, shape.inner_span);
      out.add(` & $Brand.Brand<"${name}">;\n`);
      out.add(`export declare const ${name}: (value: ${inner}) => ${name};\n`);

      return;
    }

    case "Alias":
      out.add("export type ");
      out.name(name, span);
      out.add(" = ");
      out.type(typeText(shape.inner), shape.inner_span);
      out.add(";\n");

      return;
    case "Struct":
      if (shape.fields.length === 0) {
        // An interface without members would accept any value, a string included.
        out.add("export type ");
        out.name(name, span);
        out.add(" = Readonly<Record<string, never>>;\n");

        return;
      }

      out.add("export interface ");
      out.name(name, span);
      out.add(" {");
      addFields(out, shape.fields, isSent);
      out.add(" }\n");

      return;
    case "Enum":
      out.add("export type ");
      out.name(name, span);
      out.add(" =");

      if (shape.variants.length === 0) out.add(" never");

      for (const variant of shape.variants) {
        out.add("\n  | ");

        if (shape.tag !== "") {
          out.add(`{ readonly ${keyText(shape.tag)}: `);
          out.type(JSON.stringify(variant.wire), variant.span);
          out.add(";");
          addFields(out, variant.fields, isSent);
          out.add(" }");
        } else if (variant.fields.length === 0) {
          out.type(JSON.stringify(variant.wire), variant.span);
        } else if (variant.bare) {
          for (const { type, type_span } of variant.fields) out.type(typeText(type), type_span);
        } else if (shape.untagged) {
          out.add("{");
          addFields(out, variant.fields, isSent);
          out.add(" }");
        } else {
          out.add("{ readonly ");
          addKey(out, variant.wire, variant.span);
          out.add(": {");
          addFields(out, variant.fields, isSent);
          out.add(" } }");
        }
      }

      out.add(";\n");
  }
};

const addMethod = (out: ModuleText, method: Method): void => {
  out.add("  readonly ");
  out.name(method.name, method.span);
  out.add(": (");

  if (method.params.length > 0) {
    out.add("input: {");

    for (const param of method.params) {
      out.add(" readonly ");
      out.name(param.name, param.span);
      // Leaving out an optional query parameter is how a client says `.None`.
      out.add(param.place === "Query" && param.type.kind === "Option" ? "?: " : ": ");
      out.type(typeText(param.type), param.type_span);
      out.add(";");
    }

    out.add(" }");
  }

  out.add(") => $Effect.Effect<");

  if (method.output.kind === "Unit") {
    out.add("void");
  } else {
    out.type(typeText(method.output), method.output_span);
  }

  out.add(", ");

  for (const error of method.errors) {
    out.name(error.name, error.span);
    out.add(" | ");
  }

  out.add("$TransportError>;\n");
};

/** Whether a declaration of the file holds any JSON. */
const usesJson = ({ types, services }: Pick<FileContract, "types" | "services">): boolean =>
  JSON.stringify([types, services]).includes('"kind":"Json"');

/** The TypeScript a checker sees for one `.blood` file. */
export const emitTypes = (contract: Contract, file: string, source: string): VirtualModule => {
  const { types, errors, services, siblings } = fileContract(contract, file);
  const out = new ModuleText(source);

  // Only what is used: `noUnusedLocals` also looks at a virtual module.
  if (types.some(({ shape }) => shape.kind === "Brand")) {
    out.add('import type * as $Brand from "effect/Brand";\n');
  }

  if (usesJson({ types, services })) {
    out.add('import type { Json as $Json } from "effect/Schema";\n');
  }

  if (errors.length > 0) {
    out.add(`import type { DomainError as $DomainError } from ${CLIENT};\n`);
  }

  if (services.length > 0) {
    out.add('import type * as $Effect from "effect/Effect";\n');
    out.add("import type { ClientOptions as $ClientOptions, ");
    out.add(`TransportError as $TransportError } from ${CLIENT};\n`);
  }

  // A checker reports what is refused in the files it loads. This loads each file of the package that
  // has a refusal, so a check fails where the Vite and Bun plugins stop the build.
  for (const at of new Set(contract.diagnostics.map(({ span }) => span.file))) {
    const path = contract.files[at];

    if (path !== undefined && path !== file) {
      out.add(`import ${JSON.stringify(importPath(file, path))};\n`);
    }
  }

  const used = usedNames({ types, services });

  for (const { path, names } of siblings) {
    const imported = names.filter((name) => used.has(name));

    if (imported.length > 0) {
      out.add(`import type { ${imported.join(", ")} } from ${JSON.stringify(path)};\n`);
    }

    if (services.length > 0) out.add(`export * from ${JSON.stringify(path)};\n`);
  }

  const sent = sentTypes(contract);

  for (const type of types) addType(out, type, sent.has(type.name));

  for (const { name, status, message_key, span } of errors) {
    out.add("export interface ");
    out.name(name, span);
    out.add(
      ` extends $DomainError<${JSON.stringify(name)}, ${status}, ${JSON.stringify(message_key)}> {}\n`,
    );
  }

  for (const service of services) {
    out.add("export interface ");
    out.name(service.name, service.span);
    out.add(" {\n");

    for (const method of service.methods) addMethod(out, method);
    out.add(
      `}\nexport declare const ${service.name}: (options: $ClientOptions) => ${service.name};\n`,
    );
  }

  out.add("export {};\n");

  return { text: out.text, mappings: out.mappings };
};

/** The JavaScript that runs for the same file: thin calls into the client, fed by the same IR. */
export const emitModule = (contract: Contract, file: string): string => {
  const { types, services, siblings } = fileContract(contract, file);
  const lines: Array<string> = [];

  if (services.length > 0) {
    lines.push('import { makeClient as $makeClient } from "blood-content-mapper/client";');

    for (const { path } of siblings) lines.push(`export * from ${JSON.stringify(path)};`);
    lines.push(`const $types = ${JSON.stringify(withoutSpans(contract.types))};`);
    lines.push(`const $errors = ${JSON.stringify(withoutSpans(contract.errors))};`);
    const paths = contract.services.flatMap((service) => service.methods.map(({ path }) => path));

    lines.push(`const $paths = ${JSON.stringify([...new Set(paths)])};`);
  }

  for (const { name, shape } of types) {
    if (shape.kind === "Brand") lines.push(`export const ${name} = (value) => value;`);
  }

  for (const { name, methods } of services) {
    const table = JSON.stringify(withoutSpans(methods));

    lines.push(
      `export const ${name} = (options) => $makeClient({ types: $types, errors: $errors, methods: ${table}, paths: $paths }, options);`,
    );
  }

  lines.push("export {};");

  return `${lines.join("\n")}\n`;
};
