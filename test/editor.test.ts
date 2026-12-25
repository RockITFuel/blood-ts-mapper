/** The same mapping in an editor: `tsc --lsp`, spoken to over standard input and output. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { startEditor } from "./editor.ts";
import { ROOT } from "./programs.ts";
import { API, CONSUMER, copyWorkspace, TYPES } from "./workspace-copy.ts";

const RENAMED = { from: "pub lost_energy_kwh", to: "pub lost_energy_mwh" };

describe.each(["tsc", "tsrs"])("%s --lsp", (checker) => {
  let copy: Awaited<ReturnType<typeof copyWorkspace>>;
  let editor: Awaited<ReturnType<typeof startEditor>>;

  const uriOf = (file: string): string => pathToFileURL(join(copy.folder, file)).href;

  const open = async (file: string, languageId: string, text?: string): Promise<void> => {
    editor.notify("textDocument/didOpen", {
      textDocument: {
        uri: uriOf(file),
        languageId,
        version: 1,
        text: text ?? (await copy.read(file)),
      },
    });
  };

  const at = async (file: string, text: string) => {
    const { line, column } = await copy.placeOf(file, text);

    return { line: line - 1, character: column - 1 };
  };

  const diagnostics = (file: string) =>
    editor.request("textDocument/diagnostic", { textDocument: { uri: uriOf(file) } });

  beforeEach(async () => {
    copy = await copyWorkspace();
    editor = await startEditor(
      [join(ROOT, "node_modules/.bin", checker), "--lsp", "--stdio"],
      copy.folder,
    );
    await open(CONSUMER, "typescript");
  });
  afterEach(async () => {
    await editor.stop();
    await copy.remove();
  });

  test("hover shows the Blood field and definition opens its line", async () => {
    const place = {
      textDocument: { uri: uriOf(CONSUMER) },
      position: await at(CONSUMER, "lost_energy_kwh"),
    };

    expect(await editor.request("textDocument/hover", place)).toMatchObject({
      contents: { value: "(property) AlarmCase.lost_energy_kwh: bigint" },
    });
    expect(await editor.request("textDocument/definition", place)).toMatchObject([
      { uri: uriOf(TYPES), range: { start: await at(TYPES, "lost_energy_kwh") } },
    ]);
  });

  test("definition of a raw identifier covers r#type", async () => {
    const { line, character } = await at(CONSUMER, "row.type");
    const start = await at(TYPES, "r#type:");

    expect(
      await editor.request("textDocument/definition", {
        textDocument: { uri: uriOf(CONSUMER) },
        position: { line, character: character + "row.".length },
      }),
    ).toMatchObject([
      { range: { start, end: { ...start, character: start.character + "r#type".length } } },
    ]);
  });

  test("an unsaved change in the .blood file shows up in the consumer", async () => {
    expect(await diagnostics(CONSUMER)).toMatchObject({ items: [] });
    await open(TYPES, "blood", (await copy.read(TYPES)).replace(RENAMED.from, RENAMED.to));
    expect(await diagnostics(CONSUMER)).toMatchObject({
      items: [{ code: 2551, range: { start: await at(CONSUMER, "lost_energy_kwh") } }],
    });
  });

  test("a saved comment above a field moves its place, though the contract says the same", async () => {
    expect(await diagnostics(CONSUMER)).toMatchObject({ items: [] });
    await copy.edit(TYPES, "@derive", "/// é\n/// one more line\n@derive");
    editor.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: uriOf(TYPES), type: 2 }] });
    expect(
      await editor.request("textDocument/definition", {
        textDocument: { uri: uriOf(CONSUMER) },
        position: await at(CONSUMER, "lost_energy_kwh"),
      }),
    ).toMatchObject([{ range: { start: await at(TYPES, "lost_energy_kwh") } }]);
  });

  test("a saved change in another file of the package reaches the mapped service", async () => {
    expect(await diagnostics(CONSUMER)).toMatchObject({ items: [] });
    // Without the derive, the service file can no longer name the type.
    await copy.edit(
      TYPES,
      "@derive(std.Json, Copy, Eq, Show)\npub struct HealthReport",
      "pub struct HealthReport",
    );
    editor.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: uriOf(TYPES), type: 2 }] });
    expect(await diagnostics(CONSUMER)).toMatchObject({
      items: [
        { code: 2339, range: { start: await at(CONSUMER, "health()") } },
        { code: 18046, range: { start: await at(CONSUMER, "report.ready") } },
      ],
    });
    await open(API, "blood");
    expect(await diagnostics(API)).toMatchObject({
      items: [{ range: { start: await at(API, "HealthReport") } }],
    });
  });
});
