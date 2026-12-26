/**
 * Says how interop.ts and state.ts run Blood. Here it is the native program that the first
 * argument names. ../cloudflare/side.ts replaces this file when the probes run in a Worker.
 */
import { spawn, spawnSync } from "node:child_process";

const [program, only] = process.argv.slice(2);
if (!program) throw new Error("Pass the path to the Blood probe as the first argument");
export { only };

export const binary = {
  run(...args: string[]) {
    const result = spawnSync(program, args, { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`blood ${args.join(" ")}: ${result.signal ?? result.status} ${result.stderr}`);
    }
  },

  async work(path: string, ms: number, body: () => Promise<void>) {
    const worker = spawn(program, ["work", path, String(ms)], {
      stdio: ["ignore", "ignore", "inherit"],
      timeout: 65_000,
      killSignal: "SIGKILL",
    });
    let stopping = false;
    const exited = new Promise<Error | undefined>((resolve) => {
      worker.once("error", resolve);
      worker.once("exit", (code, signal) => {
        if (code === 0 || (stopping && signal === "SIGKILL")) {
          resolve(undefined);
        } else {
          resolve(new Error(`Blood worker exited during the test (${signal ?? code})`));
        }
      });
    });
    try {
      await body();
    } finally {
      stopping = true;
      worker.kill("SIGKILL");
      const error = await exited;
      if (error) throw error;
    }
  },
};

/** A Worker waits for its pending storage writes between scenes. */
export const finishScene: (() => Promise<void>) | undefined = undefined;

/** What the workflows in Blood call, by name. */
export type Functions = Record<string, (input: any) => unknown>;

/** Returns the workflows in Blood as a router, if they are WebAssembly. */
export const bloodRouter: ((functions: Functions, branchConcurrency: number) => any) | undefined = undefined;
