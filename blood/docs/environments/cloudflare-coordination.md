<!-- code: ../examples/coordinated -->

# Cloudflare Coordination

Run native Blood workers on several machines and keep their records in the same Cloudflare Durable Object. Each program connects to the Worker over a WebSocket. The program runs the workflows. The object saves executions, steps, stores, effects and joins in SQLite.

A TypeScript process using `connectRemoteRuntime` can share this object. For workflows that run **inside** a Cloudflare Worker, see [Cloudflare Execution](./cloudflare-execution.md).

> We have tested the native client against the TypeScript `RuntimeObject` in local `workerd`, including a switch of language during a wait. We have not tested it in a live Cloudflare deployment. Blood is pre-alpha and its TLS implementation is unaudited.

## Set up the Worker

Use the same [state Worker](../../../docs/environments/cloudflare-coordination.md#set-up-the-worker) as a TypeScript program. It exports a subclass of `RuntimeObject()` and uses `runtimeFetch` to authenticate requests and route each deployment to its own object. Configure a SQLite Durable Object binding and keep the bearer token in a secret.

Update the state Worker to the matching TypeScript release first. Keep the same Worker, binding and deployment ID. The Blood client refuses a connection to an older runtime that would ignore delivery leases on replay, store writes and child starts.

Keep the same URL when switching languages. For example, `https://state.example.com/shop` and `https://state.example.com/staging` select different objects. An empty object at a different URL has no record of the work that already ran.

## Connect the program

The example in `blood/examples/coordinated` reads the deployment URL and token from the environment. Its connection lasts until the worker stops.

```blood [main.blood]
pub fn main() fails { durable.Infrastructure } {
    provide { std.sys.SystemEnv, durable_host.Serving, http.DnsLookup } {
        let url = std.os.env("STATE_URL") ?? fail durable.Infrastructure { message: "set STATE_URL to the deployment URL" }
        let token = std.os.env("STATE_TOKEN") ?? fail durable.Infrastructure { message: "set STATE_TOKEN to the bearer token" }
        provide { durable_remote.Connect(.{ url, token }) } {
            let result = durable_host.with_signals() { move stop =>
                provide { durable_host.Signals(move stop) } { try run() }
            }?
            result?
        }
    }
}
```

Build it from `blood/`. Supply `STATE_TOKEN` through the process environment. The example only claims the workflow named `pack`.

```sh
blood build coordinated.main -o /tmp/coordinated
STATE_URL=https://state.example.com/shop /tmp/coordinated
```

## Use a separate project

Copy `main.blood` from `blood/examples/coordinated` into a new directory. This program needs the HTTP client and DNS lookup. It keeps no local database.

```blood [standalone/coordinated/package.blood]
Package {
    name: "coordinated"
    entry: "coordinated.main"
    deps: [
        Dep {
            name: "durable"
            source: .Git { url: "https://github.com/notationlabs/durable.git", branch: "main", path: "blood/packages/durable" }
            caps: [.Clock, .Random, .Scheduler]
        }
        Dep {
            name: "durable_host"
            source: .Git { url: "https://github.com/notationlabs/durable.git", branch: "main", path: "blood/packages/host" }
            caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]
        }
        Dep {
            name: "durable_remote"
            source: .Git { url: "https://github.com/notationlabs/durable.git", branch: "main", path: "blood/packages/remote" }
            caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler]
        }
        Dep {
            name: "http"
            source: .Blood
            caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler]
        }
    ]
    grants: [
        Grant { via: ["durable", "durable_db"], caps: [.Clock] }
        Grant { via: ["durable", "sql"], caps: [.Clock] }
        Grant { via: ["http", "schedule"], caps: [.Clock] }
        Grant { via: ["http", "tls"], caps: [.Fs] }
        Grant { via: ["http", "tls.io"], caps: [.Fs, .Net] }
    ]
}
```

Save the manifest as `package.blood` beside `main.blood`. Use the same [Git revision](../core/quickstart.md#use-durable-in-a-separate-project) for all three Durable packages. Run `blood pkg lock` and commit the lock file. Build the program with `blood build coordinated.main -o coordinated`.

## Run workflows

Each dispatcher task gets its own step history and router. They share the connection. Use the same lease duration in `Steps` and `work`.

```blood [main.blood (worker)]
const LEASE_MS: u64 = 30_000
// ...
pub fn serve(worker: durable.Dispatcher) needs { durable_remote.Connection, durable_host.Live, durable.Shutdown } fails { durable.Infrastructure } {
    provide {
        durable_remote.Client, durable.Step.Live, durable.Step.HandsOver,
        durable_remote.Steps(LEASE_MS), durable.Log.Live, durable.Router.Empty, pack.Route,
    } {
        worker.run()?
    }
}

pub fn run() needs { durable_remote.Connection, durable_host.Live, durable.Shutdown } fails { durable.Infrastructure } {
    race {
        durable_remote.watch() catch {
            std.tasks.Cancelled {} => fail durable.Infrastructure { message: "worker interrupted" },
            _ => ?,
        },
        durable.work(.{ concurrency: 2, lease_ms: LEASE_MS, poll_ms: 1_000, filter: .{ workflow_ids: .Some(["pack"]) } }) { worker => try serve(worker) }?,
    }
}
```

`watch` checks a quiet connection. If reconnecting fails for too long, it raises `durable.Infrastructure` and the race ends the worker. Have your process manager report and restart the failed program.

The object tells the dispatcher when work becomes due. Keep polling as well. A timer can expire while no process is writing, and a notification can be missed during a disconnect. A longer `poll_ms` reduces calls to the object at the cost of more delay in these cases.

## Starting and observing executions

Provide `durable_remote.Client` inside `durable_remote.Connect`. Use the same [trigger and wait functions](../core/local-sdk.md) as with SQLite. Pass a longer poll interval to `durable.wait` when each read goes over the network. Each deployment token allows operations across that deployment. Keep it out of browser code. For public requests, expose [HTTP routes](../core/http-server.md) with your own authorization policy.

## Switching an existing worker

Keep the same deployment URL, workflow ID, parameter encoding, step keys and workflow version. For a staged switch, limit each worker to the workflows it can run. Stop the old worker after the new worker can claim from the same object. See [Moving from TypeScript](../core/moving-from-typescript.md) and the [remote client reference](../reference/remote.md).

## Local verification

From `blood/probes/cloudflare`, run `npm ci` and `npm test remote` after installing the workspace dependencies and Blood. The probe starts a local object and checks replay in both directions. It deliberately drops an admission reply and checks that retrying returns the original answer. It needs no Cloudflare account.
