/** A minimal LSP client for `--lsp --stdio`, enough to ask for hover, definition and diagnostics. */
import { pathToFileURL } from "node:url";

type Json = string | number | boolean | null | ReadonlyArray<Json> | Params;

interface Params {
  readonly [key: string]: Json;
}

interface Message {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: Params;
  readonly result?: Json;
}

interface Reply {
  readonly id?: number | string;
  readonly method?: string;
  readonly result?: unknown;
  readonly error?: { readonly message: string };
}

export const startEditor = async (command: ReadonlyArray<string>, folder: string) => {
  const child = Bun.spawn([...command], {
    cwd: folder,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });

  const waiting = new Map<number | string, (reply: Reply) => void>();
  let next = 0;

  const write = (message: Message): void => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });

    void child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    void child.stdin.flush();
  };

  const receive = (reply: Reply): void => {
    if (reply.method !== undefined) {
      // The server asks for settings and registrations; `null` leaves its defaults.
      if (reply.id !== undefined) write({ id: reply.id, result: null });
    } else if (reply.id !== undefined) {
      waiting.get(reply.id)?.(reply);
      waiting.delete(reply.id);
    }
  };

  const read = async (): Promise<void> => {
    let pending = Buffer.alloc(0);

    for await (const chunk of child.stdout) {
      pending = Buffer.concat([pending, chunk]);

      for (;;) {
        const start = pending.indexOf("\r\n\r\n") + 4;
        const length = /content-length: (\d+)/iu.exec(pending.toString("latin1", 0, start))?.[1];

        if (start === 3 || length === undefined || pending.length < start + Number(length)) break;
        receive(JSON.parse(pending.toString("utf8", start, start + Number(length))));
        pending = pending.subarray(start + Number(length));
      }
    }

    for (const settle of waiting.values()) settle({ error: { message: "the server stopped" } });
  };

  const reading = read();

  const request = (method: string, params: Params): Promise<unknown> => {
    const id = (next += 1);
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();

    waiting.set(id, ({ result, error }) =>
      error === undefined ? resolve(result) : reject(new Error(`${method}: ${error.message}`)),
    );
    write({ id, method, params });

    return promise;
  };

  const notify = (method: string, params: Params): void => write({ method, params });

  await request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(folder).href,
    // The editor's counterpart of `--runExternalCode`.
    initializationOptions: { runExternalCode: true },
    capabilities: { textDocument: { hover: { contentFormat: ["plaintext"] } } },
  });
  notify("initialized", {});

  return {
    request,
    notify,
    stop: async (): Promise<void> => {
      child.kill();
      await child.exited;
      await reading;
    },
  };
};
