/** Builds the Blood programs the tests run, and lets `bun test` import `.blood` files. */
import { bloodBun } from "blood-content-mapper/plugin";

import { buildPrograms } from "./programs.ts";

buildPrograms();

await Bun.plugin(bloodBun);
