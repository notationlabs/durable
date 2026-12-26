// Replaces ../interop/side.ts in the Worker. The workflows in Blood are WebAssembly here, and
// the probe delivers them like those in TypeScript.
import { bloodWorkflows } from "@notation/durable-blood-cloudflare";
import module from "./probe.wasm";
import type { Functions } from "../interop/side";

export const binary = undefined;

/** A pattern for the names of scenes. */
export let only: string | undefined;
export let finishScene: () => Promise<void>;
export function choose(pattern: string | undefined, sync: () => Promise<void>) {
  finishScene = sync;
  only = pattern;
}

export const bloodRouter = (functions: Functions, branchConcurrency: number) =>
  bloodWorkflows(module, { functions, branchConcurrency });
