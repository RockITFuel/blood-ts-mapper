/** Builds the extractor the mapper runs, and the two servers of the examples and the tests, into `out/`. */
import { buildPrograms } from "../test/programs.ts";

buildPrograms();
console.log("built out/blood-contract, out/alarm-cases and out/wire-types");
