/**
 * The content mapper process: JSON-RPC over standard input and output, as described by
 * `typescript/schemas/contentmapper.schema.json`. The compiler starts it and tells it to stop.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import * as Schema from "effect/Schema";

import { emitTypes } from "./emit.ts";
import { extractContract, extractorStamp } from "./extract.ts";
import { contractHash, packageFiles, packageRoot, readSources, sha256 } from "./sources.ts";

const Options = Schema.Struct({
  /** Blood package folders, relative to the tsconfig. The mapper reads no other folder. */
  packages: Schema.Array(Schema.String),
});

const Id = Schema.Union([Schema.String, Schema.Int]);

const Request = Schema.Union([
  Schema.Struct({
    id: Id,
    method: Schema.Literal("initialize"),
    params: Schema.Struct({ positionEncodings: Schema.Array(Schema.String) }),
  }),
  Schema.Struct({
    id: Id,
    method: Schema.Literal("openProject"),
    params: Schema.Struct({
      configFileName: Schema.String,
      projectHandle: Schema.String,
      options: Schema.optional(Schema.Unknown),
    }),
  }),
  Schema.Struct({
    id: Id,
    method: Schema.Literal("transform"),
    params: Schema.Struct({
      fileName: Schema.String,
      content: Schema.String,
      projectHandle: Schema.String,
    }),
  }),
  Schema.Struct({
    id: Id,
    method: Schema.Literal("closeProject"),
    params: Schema.Struct({ projectHandle: Schema.String }),
  }),
]);

type Request = typeof Request.Type;

type Params<Name extends Request["method"]> = Extract<Request, { method: Name }>["params"];

const readRequest = Schema.decodeUnknownSync(Request);

/** What every message has, also one this mapper does not know. Without an `id` it is a notification. */
const Envelope = Schema.Struct({ id: Schema.optional(Id), method: Schema.String });

const readEnvelope = Schema.decodeUnknownSync(Envelope);

const readOptions = Schema.decodeUnknownSync(Options);

/** The number after `blood` in a diagnostic. The names are those of the extractor. */
const CODES = new Map(
  Object.entries({
    syntax: 1001,
    unsupported_type: 1002,
    unsupported_attribute: 1003,
    unsupported_error: 1004,
  }),
);

/** Package roots per open project. */
const projects = new Map<string, ReadonlyArray<string>>();

const invalidOptions = (path: ReadonlyArray<string | number>, messageText: string) => ({
  configIdentity: "invalid",
  optionDiagnostics: [{ path, code: 1005, messageText }],
});

/**
 * What a transform of the package depends on besides the text of its own file. The checker keeps its
 * transforms while this stays the same, so a comment in one file leaves the others alone.
 */
const packageIdentity = (root: string): string => {
  const sources = readSources(root);

  try {
    return `${extractorStamp()} ${contractHash(extractContract(root), root)}`;
  } catch {
    // `transform` reports it at the import. Another text is another chance.
    return `${extractorStamp()} ${sha256(JSON.stringify(sources))}`;
  }
};

const openProject = ({ configFileName, projectHandle, options }: Params<"openProject">) => {
  let packages: ReadonlyArray<string>;

  try {
    packages = readOptions(options).packages;
  } catch (error) {
    return invalidOptions([], String(error));
  }

  const roots = packages.map((path) => resolve(dirname(configFileName), path));
  const missing = roots.findIndex((root) => !existsSync(join(root, "package.blood")));

  if (missing !== -1) {
    return invalidOptions(["packages", missing], "no package.blood in this folder");
  }

  try {
    const identity = roots.map((root) => `${root} ${packageIdentity(root)}`).join("\n");

    projects.set(projectHandle, roots);

    return {
      configIdentity: sha256(identity),
      watchedFiles: roots.flatMap(packageFiles),
    };
  } catch (error) {
    return invalidOptions(["packages"], String(error));
  }
};

const transform = ({ fileName, content, projectHandle }: Params<"transform">) => {
  const root = packageRoot(fileName);

  if (projects.get(projectHandle)?.includes(root) !== true) {
    throw new Error(`${root} is not in the \`packages\` option of the content mapper`);
  }

  const contract = extractContract(root, { path: fileName, text: content });
  const file = contract.files.indexOf(fileName);

  if (file === -1) throw new Error(`${fileName} is a test or a manifest, not a contract`);

  return {
    ...emitTypes(contract, fileName, content),
    extension: ".ts",
    diagnostics: contract.diagnostics
      .filter(({ span }) => span.file === file)
      .map(({ code, message, span }) => ({
        messageText: message,
        start: span.start,
        length: span.length,
        code: CODES.get(code) ?? 1000,
      })),
  };
};

/**
 * What goes wrong in a transform becomes a diagnostic at the top of the file. A protocol error
 * would fail the check too, but the compiler prints only that the mapper failed, not why.
 */
const transformOrReport = (params: Params<"transform">) => {
  try {
    return transform(params);
  } catch (error) {
    return {
      text: "export {};\n",
      mappings: [],
      extension: ".ts",
      diagnostics: [{ messageText: String(error), start: 0, length: 0, code: 1000 }],
    };
  }
};

const answer = (request: Request) => {
  switch (request.method) {
    case "initialize":
      if (!request.params.positionEncodings.includes("utf-8")) {
        throw new Error("this mapper needs utf-8 positions");
      }

      return { positionEncoding: "utf-8", diagnosticSource: "blood" };
    case "openProject":
      return openProject(request.params);
    case "transform":
      return transformOrReport(request.params);
    case "closeProject":
      projects.delete(request.params.projectHandle);

      return null;
  }
};

/** The error codes of JSON-RPC 2.0. */
const PARSE_ERROR = -32_700;

const INVALID_REQUEST = -32_600;

const METHOD_NOT_FOUND = -32_601;

const INVALID_PARAMS = -32_602;

const INTERNAL_ERROR = -32_603;

const METHODS: ReadonlySet<string> = new Set<Request["method"]>([
  "initialize",
  "openProject",
  "transform",
  "closeProject",
]);

type Reply =
  | { readonly id: Request["id"]; readonly result: ReturnType<typeof answer> }
  | {
      /** `null` when the message was too broken to hold one. */
      readonly id: Request["id"] | null;
      readonly error: { readonly code: number; readonly message: string };
    };

const send = (message: Reply): void => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });

  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
};

/** The value of `run`, or nothing after an error reply with `code`. */
const orRefuse = <Value>(
  id: Request["id"] | null,
  code: number,
  run: () => Value,
): { readonly value: Value } | undefined => {
  try {
    return { value: run() };
  } catch (error) {
    send({ id, error: { code, message: String(error) } });

    return undefined;
  }
};

/** Answers one message. A broken one gets its error, and the next message is read as usual. */
const handle = (body: string): void => {
  const json = orRefuse(null, PARSE_ERROR, () => JSON.parse(body));

  if (json === undefined) return;
  const envelope = orRefuse(null, INVALID_REQUEST, () => readEnvelope(json.value));

  if (envelope === undefined) return;
  const { id, method } = envelope.value;

  // JSON-RPC forbids a reply to a notification, and none means anything to this mapper.
  if (id === undefined) return;

  if (!METHODS.has(method)) {
    send({ id, error: { code: METHOD_NOT_FOUND, message: `unknown method ${method}` } });

    return;
  }

  const request = orRefuse(id, INVALID_PARAMS, () => readRequest(json.value));

  if (request === undefined) return;
  const result = orRefuse(id, INTERNAL_ERROR, () => answer(request.value));

  if (result !== undefined) send({ id, result: result.value });
};

const HEADER_END = "\r\n\r\n";

let pending = Buffer.alloc(0);

for await (const chunk of process.stdin) {
  pending = Buffer.concat([pending, chunk]);

  for (;;) {
    const headerEnd = pending.indexOf(HEADER_END);

    if (headerEnd === -1) break;
    const header = /content-length: (\d+)/iu.exec(pending.toString("latin1", 0, headerEnd));

    if (header === null) {
      // Where the next message starts is unknown now, so this is the last reply.
      send({ id: null, error: { code: PARSE_ERROR, message: "a message without Content-Length" } });
      process.exit(1);
    }

    const start = headerEnd + HEADER_END.length;
    const end = start + Number(header[1]);

    if (pending.length < end) break;
    handle(pending.toString("utf8", start, end));
    pending = pending.subarray(end);
  }
}
