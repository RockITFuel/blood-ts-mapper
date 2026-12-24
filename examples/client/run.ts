/** Starts the Blood server of `examples/server` and calls it through the imported `.blood` file. */
import * as Effect from "effect/Effect";

import { startServer } from "../../test/programs.ts";
import { AlarmCaseId } from "../server/api.blood";
import { connect } from "./src/consumer.ts";

await using server = await startServer();

const api = connect(server.baseUrl, "tenant-a");

console.log("ready:      ", await Effect.runPromise(api.isReady));
console.log("case-1:     ", await Effect.runPromise(api.row("case-1")));
console.log("nope:       ", await Effect.runPromise(api.row("nope")));

const refused = await Effect.runPromise(
  Effect.flip(api.archive(AlarmCaseId("case-1"))),
);

console.log("archive:    ", refused._tag);
