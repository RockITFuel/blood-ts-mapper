/** The mapper process on its own: what it answers to messages a compiler would not send. */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { ROOT } from "./programs.ts";

const framed = (body: string): string =>
  `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

const initialize = (id: number): string =>
  framed(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: { positionEncodings: ["utf-8"] },
    }),
  );

const talk = async (input: string) => {
  const child = Bun.spawn(["bun", join(ROOT, "mapper/src/server.ts")], {
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });

  const [output, errors] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  const replies = output.split(/Content-Length: \d+\r\n\r\n/u).slice(1);

  return {
    replies: replies.map((reply) => JSON.parse(reply)),
    errors,
    exitCode: await child.exited,
  };
};

const ALIVE = { id: 9, result: { positionEncoding: "utf-8" } };

test("a broken message gets its JSON-RPC error, and the next one its answer", async () => {
  const cases = [
    { body: "{nope", id: null, code: -32_700 },
    { body: "[]", id: null, code: -32_600 },
    { body: '{"jsonrpc":"2.0","id":3}', id: null, code: -32_600 },
    { body: '{"jsonrpc":"2.0","id":3,"method":"wat","params":{}}', id: 3, code: -32_601 },
    { body: '{"jsonrpc":"2.0","id":"a","method":"transform","params":{}}', id: "a", code: -32_602 },
    {
      body: '{"jsonrpc":"2.0","id":4,"method":"initialize","params":{"positionEncodings":[]}}',
      id: 4,
      code: -32_603,
    },
  ];

  const { replies, errors, exitCode } = await talk(
    [...cases.map(({ body }) => framed(body)), initialize(9)].join(""),
  );

  expect(replies).toMatchObject([...cases.map(({ id, code }) => ({ id, error: { code } })), ALIVE]);
  expect({ errors, exitCode }).toEqual({ errors: "", exitCode: 0 });
});

test("a notification gets no reply", async () => {
  const { replies } = await talk(framed('{"jsonrpc":"2.0","method":"exit"}') + initialize(9));

  expect(replies).toMatchObject([ALIVE]);
});

test("without a length the next message cannot be found, so the mapper says so and stops", async () => {
  const { replies, exitCode } = await talk(`Other: 1\r\n\r\n{}${initialize(9)}`);

  expect(replies).toMatchObject([{ id: null, error: { code: -32_700 } }]);
  expect(exitCode).toBe(1);
});
