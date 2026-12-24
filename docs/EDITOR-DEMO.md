# Live demo in an editor

Rename a field in a `.blood` file and see the TypeScript error appear in the client, before you save.

| Side | File |
| --- | --- |
| Left | [`examples/server/contract.blood`](../examples/server/contract.blood) |
| Right | [`examples/client/src/consumer.ts`](../examples/client/src/consumer.ts) |

## Before you open the editor

```sh
bun install
bun run build     # the mapper needs out/blood-contract
```

`bun` must be on the PATH the editor sees, because the TypeScript server starts the mapper with it. If hover does not work, start the editor from a terminal: `code .` or `zed .`.

## VS Code

1. Install the TypeScript 7 extension. VS Code offers it when you open the folder, or run:

   ```sh
   code --install-extension TypeScriptTeam.native-preview
   ```

2. Install the Blood highlighting:

   ```sh
   git clone --depth 1 https://github.com/anomalyco/blood
   cd blood/editors/textmate
   bunx @vscode/vsce package
   code --install-extension blood-0.1.0.vsix
   ```

3. Open this folder and trust the workspace. The server and the mapper are programs from the folder, so read [the security note](../README.md#security) first.
4. Optional: run `Select TypeScript Version...` from the command palette and choose the workspace version. Until you do, VS Code ignores the `tsdk.path` of a workspace and uses the server inside the extension. The demo works with both.
5. Open the two files side by side.

[`.vscode/settings.json`](../.vscode/settings.json) sets:

| Setting | Why |
| --- | --- |
| `js/ts.experimental.useTsgo` | use the TypeScript 7 language server |
| `js/ts.tsdk.path` | offer `tsrs` from the lockfile as the workspace version |
| `js/ts.contentMappers.enabled` | let it start content mappers; the extension sends this as `runExternalCode` |

On Windows, `tsrs` has another `tsdk` folder; see the [tsrs editor setup](https://github.com/oxc-project/tsrs/blob/main/docs/LSP.md#editor-setup).

## Zed

1. Install the Blood highlighting: clone `anomalyco/blood` as above, run `zed: install dev extension` from the command palette, and choose `blood/editors/zed`.
2. Open this folder and trust the worktree. Zed ignores `.zed/settings.json` until you do.
3. Open the two files side by side.

[`.zed/settings.json`](../.zed/settings.json) runs `tsrs --lsp --stdio` in the slot of `typescript-language-server`, with `"initialization_options": { "runExternalCode": true }`. It gives the `Blood` language the same server. Without that, the server sees a `.blood` file only after you save it.

## The demo

1. In `consumer.ts`, hover over `lost_energy_kwh`: `(property) AlarmCase.lost_energy_kwh: bigint`.
2. Go to definition: the editor opens the field in `contract.blood`.
3. In `contract.blood`, rename `lost_energy_kwh` to `lost_energy_mwh`. Do not save.
4. `consumer.ts` shows:

   ```text
   TS2551: Property 'lost_energy_kwh' does not exist on type 'AlarmCase'. Did you mean 'lost_energy_mwh'?
   ```

5. Undo, and the error is gone.

More edits that break the client:

| In `contract.blood` | In `consumer.ts` |
| --- | --- |
| `pub priority: u8` to `pub priority: str` | TS2322 on `priority` |
| `pub r#type: str` to `pub r#type: Option<str>` | TS2322 on `kind` |
| a new variant in `CaseEvent` | TS2345 on the `Match` that must handle every variant |
| `pub tags: Vec<str>` to `pub tags: Map<str, u32>` | an error in `contract.blood` itself: `Map` has no TypeScript mapping |

The same without an editor: `bun run example:broken`.
