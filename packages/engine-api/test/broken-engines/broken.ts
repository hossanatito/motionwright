import { defineEngineTests, testContext } from "../../src/conformance.js";
import type { Engine } from "../../src/index.js";
import { plainEngine } from "../plain-engine/engine.js";

/** Runs the engine tests on a copy of the plain engine with one fault an engine could really have. */
export function testBrokenEngine(name: string, fault: Partial<Engine>): void {
  defineEngineTests(name, async () => ({
    engine: { ...plainEngine, ...fault },
    ctx: testContext(),
  }));
}
