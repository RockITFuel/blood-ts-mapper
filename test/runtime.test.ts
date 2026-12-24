/** The client the plugin makes, against the real Blood server and against servers that misbehave. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { bloodVite } from "blood-content-mapper/plugin";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { build } from "vite";

import { AlarmCaseId, AlarmCasesApi, TenantId, Timestamp } from "../examples/server/api.blood";
import { ROOT, startServer } from "./programs.ts";
import { API, copyWorkspace } from "./workspace-copy.ts";

const VIEWER = { "X-Test-Tenant": "tenant-a" };

const MANAGER = { ...VIEWER, "X-Test-Role": "manager" };

const failureOf = <Value, Failure>(effect: Effect.Effect<Value, Failure>): Promise<Failure> =>
  Effect.runPromise(Effect.flip(effect));

/** A server that gives every request the same answer. */
const answering = (body: string, status = 200, contentType = "application/json") =>
  Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(body, { status, headers: { "content-type": contentType } }),
  });

describe("against the Blood server", () => {
  let server: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    server = await startServer();
  });
  afterAll(() => server.stop());

  const as = (headers: Record<string, string>) =>
    AlarmCasesApi({ baseUrl: server.baseUrl, headers });

  test("reads a case without losing a digit of a u64", async () => {
    const row = await Effect.runPromise(as(VIEWER).get({ id: AlarmCaseId("case-1") }));

    expect(row).toEqual({
      id: AlarmCaseId("case-1"),
      tenant_id: TenantId("tenant-a"),
      asset_id: row.asset_id,
      type: "pump_offline",
      status: "Open",
      assignee: null,
      opened_at: Timestamp(1_798_106_400_000n),
      lost_energy_kwh: 9_007_199_254_740_993n,
      priority: 1,
      tags: ["grid", 'roof "B"'],
      history: [{ kind: "Opened", at: Timestamp(1_798_106_400_000n) }],
    });
  });

  test("sends a query, a body and a path", async () => {
    const api = as(MANAGER);
    const tenant_id = TenantId("tenant-a");
    const id = AlarmCaseId("case-1");

    expect(await Effect.runPromise(api.list({ tenant_id }))).toHaveLength(1);
    expect(await Effect.runPromise(api.list({ tenant_id, status: "Resolved" }))).toEqual([]);
    const at = Timestamp(2n ** 64n - 1n);
    const assigned = await Effect.runPromise(api.assign({ id, input: { assignee: "kim", at } }));

    expect(assigned.assignee).toBe("kim");
    expect(assigned.history.at(-1)).toEqual({ kind: "Assigned", at, assignee: "kim" });
  });

  test("answers NotFound and Forbidden as errors for catchTag", async () => {
    const missing = as(VIEWER)
      .get({ id: AlarmCaseId("a b?#%é") })
      .pipe(Effect.catchTag("NotFound", (error) => Effect.succeed(error.messageKey)));

    expect(await Effect.runPromise(missing)).toBe("alarm_cases.not_found");
    const forbidden = await failureOf(as(VIEWER).archive({ id: AlarmCaseId("case-1") }));

    expect(forbidden).toBeInstanceOf(Error);
    expect(forbidden).toMatchObject({ _tag: "Forbidden", status: 403 });
  });

  test("answers nothing for a method that returns ()", async () => {
    const other = await startServer();

    try {
      const api = AlarmCasesApi({ baseUrl: other.baseUrl, headers: MANAGER });

      expect(await Effect.runPromise(api.archive({ id: AlarmCaseId("case-1") }))).toBeUndefined();
    } finally {
      await other.stop();
    }
  });

  test("does not take the 404 of an unknown route for NotFound", async () => {
    const api = AlarmCasesApi({ baseUrl: `${server.baseUrl}/elsewhere`, headers: VIEWER });

    expect(await failureOf(api.get({ id: AlarmCaseId("case-1") }))).toMatchObject({
      _tag: "TransportError",
      reason: "UnexpectedStatus",
      status: 404,
    });
  });

  test("reports the 400 the Blood router gives a slash in an id", async () => {
    expect(await failureOf(as(VIEWER).get({ id: AlarmCaseId("a/b") }))).toMatchObject({
      _tag: "TransportError",
      reason: "UnexpectedStatus",
      status: 400,
    });
  });

  test("refuses input the URL or Blood cannot hold, before it is sent", async () => {
    const api = as(MANAGER);

    for (const segment of ["", ".", ".."]) {
      expect(await failureOf(api.archive({ id: AlarmCaseId(segment) }))).toMatchObject({
        _tag: "TransportError",
        reason: "InvalidInput",
      });
    }

    const at = Timestamp(-1n);
    const id = AlarmCaseId("case-1");

    expect(await failureOf(api.assign({ id, input: { assignee: "kim", at } }))).toMatchObject({
      reason: "InvalidInput",
    });
  });

  test("works the same in a Vite build", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "blood-vite-"));

    try {
      await build({
        root: ROOT,
        configFile: false,
        logLevel: "error",
        plugins: [bloodVite()],
        build: {
          outDir,
          lib: {
            entry: resolve(ROOT, "examples/server/api.blood"),
            formats: ["es"],
            fileName: "api",
          },
        },
      });
      const files = [...new Bun.Glob("*.js").scanSync(outDir)];

      expect(files).toHaveLength(1);
      const bundle = join(outDir, files[0] ?? "");

      const script = `import { AlarmCasesApi } from ${JSON.stringify(bundle)};
        import * as Effect from "effect/Effect";
        const api = AlarmCasesApi(${JSON.stringify({ baseUrl: server.baseUrl, headers: VIEWER })});
        const row = await Effect.runPromise(api.get({ id: "case-1" }));
        console.log(row.lost_energy_kwh);`;

      const run = Bun.spawnSync(["bun", "-e", script], { cwd: ROOT });

      expect(run.stdout.toString().trim()).toBe("9007199254740993n");
      expect(await Bun.file(bundle).text()).not.toContain(ROOT);
    } finally {
      await rm(outDir, { recursive: true });
    }
  });
});

test("Vite builds again after a change in a file of the package that no module imports", async () => {
  const copy = await copyWorkspace();

  const watcher = await build({
    root: copy.folder,
    configFile: false,
    logLevel: "error",
    plugins: [bloodVite()],
    build: {
      // Polling: the native watcher misses edits on a busy machine, and this test is about the plugin.
      watch: { watcher: { usePolling: true, pollInterval: 100 } },
      lib: { entry: join(copy.folder, API), formats: ["es"], fileName: "api" },
    },
  });

  if (!("on" in watcher)) throw new Error("Vite did not start to watch");

  try {
    const built = Promise.withResolvers<string>();
    const rebuilt = Promise.withResolvers<string>();

    // Only this file counts: the watcher may also report the imported files when it starts.
    watcher.on("change", (id) => {
      if (id.endsWith("main.blood")) rebuilt.resolve("rebuilt");
    });
    watcher.on("event", ({ code }) => {
      if (code === "END") built.resolve(code);
    });
    await built.promise;
    let seen = "not rebuilt";

    // The first build can end before the watcher listens, so one edit may go unseen: keep editing.
    for (let round = 0; round < 15 && seen !== "rebuilt"; round += 1) {
      await copy.edit(
        "examples/server/main.blood",
        "namespace alarm_cases",
        "// changed\nnamespace alarm_cases",
      );
      seen = await Promise.race([rebuilt.promise, Bun.sleep(1000).then(() => "not rebuilt")]);
    }

    expect(seen).toBe("rebuilt");
  } finally {
    await watcher.close();
    await copy.remove();
  }
  // File events arrive late on a busy machine.
}, 30_000);

describe("against a server that breaks the contract", () => {
  const cases = [
    { name: "text that is not JSON", body: "<html>" },
    { name: "a missing field", body: "{}" },
    { name: "a field of another type", body: '{"ready":"yes"}' },
  ];

  test.each(cases)("$name is a TransportError", async ({ body }) => {
    using server = answering(body);

    expect(await failureOf(AlarmCasesApi({ baseUrl: server.url.origin }).health())).toMatchObject({
      _tag: "TransportError",
      reason: "InvalidAnswer",
      status: 200,
    });
  });

  test("a problem the method does not name is a TransportError", async () => {
    using server = answering('{"title":"Not Found","status":404}', 404, "application/problem+json");
    const api = AlarmCasesApi({ baseUrl: server.url.origin });

    expect(await failureOf(api.health())).toMatchObject({ reason: "UnexpectedStatus" });
    expect(await failureOf(api.list({ tenant_id: TenantId("a") }))).toMatchObject({
      reason: "UnexpectedStatus",
    });
    expect(await failureOf(api.get({ id: AlarmCaseId("a") }))).toMatchObject({ _tag: "NotFound" });
  });

  test("a problem with a detail comes from pkg/http, not from the handler", async () => {
    const body = '{"title":"Not Found","status":404,"detail":"expected u64"}';
    using server = answering(body, 404, "application/problem+json");
    const api = AlarmCasesApi({ baseUrl: server.url.origin });

    expect(await failureOf(api.get({ id: AlarmCaseId("a") }))).toMatchObject({
      _tag: "TransportError",
      reason: "UnexpectedStatus",
      status: 404,
    });
  });

  test("an interrupted call aborts its request", async () => {
    const arrived = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<string>();

    await using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        request.signal.addEventListener("abort", () => aborted.resolve("aborted"));
        arrived.resolve();
        await aborted.promise;

        return new Response("{}");
      },
    });

    const call = Effect.runFork(AlarmCasesApi({ baseUrl: server.url.origin }).health());

    await arrived.promise;
    await Effect.runPromise(Fiber.interrupt(call));
    // File events arrive late on a busy machine.
    const late = Bun.sleep(2000).then(() => "still open");
    const outcome = await Promise.race([aborted.promise, late]);

    aborted.resolve("the test is over");
    expect(outcome).toBe("aborted");
  });

  test("a server that is down is a TransportError", async () => {
    const server = answering("");
    const baseUrl = server.url.origin;

    await server.stop(true);
    expect(await failureOf(AlarmCasesApi({ baseUrl }).health())).toMatchObject({
      _tag: "TransportError",
      reason: "Network",
      status: null,
    });
  });
});
