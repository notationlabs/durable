/**
 * Says how interop.ts and state.ts run Blood. Here it is the native program that the first
 * argument names. ../cloudflare/side.ts replaces this file when the probes run in a Worker.
 */
export const [binary, only] = process.argv.slice(2);

/** A Worker waits for its pending storage writes between scenes. */
export const finishScene: (() => Promise<void>) | undefined = undefined;

/** What the workflows in Blood call, by name. */
export type Functions = Record<string, (input: any) => unknown>;

/** Returns the workflows in Blood as a router, if they are WebAssembly. */
export const bloodRouter: ((functions: Functions, branchConcurrency: number) => any) | undefined = undefined;
