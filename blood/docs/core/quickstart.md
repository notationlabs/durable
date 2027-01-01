# Quickstart

In this guide, you run a workflow that sends an email, waits three seconds, and then sends another email.

You need Blood 0.0.23, and Clang 16 or newer.

## Install

Create a folder for the project, and add this `package.blood`:

```blood [standalone/package.blood]
Package {
    name: "quickstart"
    version: "0.1.0"
    deps: [
        Dep {
            name: "durable"
            source: .Git { url: "https://github.com/notationlabs/durable.git", tag: "v0.16.1", path: "blood/packages/durable" }
            caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]
        }
    ]
    grants: [
        Grant { via: ["durable", "bsqlite"], caps: [.Clock, .Fs, .Stdio] }
        Grant { via: ["durable", "sql"], caps: [.Clock] }
    ]
}
```

Then fetch Durable and lock its version:

```sh [Terminal]
blood pkg lock
```

Commit the generated `package.lock` with your project. It pins the exact commit, so other checkouts get the same code with `blood pkg fetch`.

The package `durable` contains the workflow runtime, the SQLite storage (`durable.sqlite`) and the connection to the computer (`durable.host`). Blood asks you to approve what a dependency may use. `caps` does this for Durable, and `grants` does it for the two packages of Blood that Durable uses to read and write SQLite files.

## Project setup

Add these files beside `package.blood`:

::code-tree{expand-all default-value="onboarding.blood"}

```blood [onboarding.blood]
namespace quickstart

@derive(durable.Activity)
pub service Email {
    fn send(to: str, subject: str)
}

@derive(durable.Workflow)
pub fn onboarding(email: str) needs { Email, durable.Step } fails { durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.run_unit("send-welcome") { Email.send(email, "Welcome to Acme") }?
    durable.Step.delay("wait", 3_000)?
    durable.Step.run_unit("send-tips") { Email.send(email, "Tips for your first week") }?
}
```

```blood [email.blood]
namespace quickstart

pub layer Email.Printed: Email needs { std.sys.Stdio } {
    fn send(to: str, subject: str) {
        std.sys.Stdio.eprintln("Sending \"$subject\" to $to")
    }
}
```

```blood [main.blood]
namespace quickstart

const FILE: str = "durable.sqlite"

/// Runs workflows on one thread. The worker calls it once for each of its threads.
fn serve(worker: durable.Dispatcher) needs { durable.db.Connection, durable.host.Live, durable.Shutdown } fails { durable.Infrastructure } {
    provide { durable.Worker, Email.Printed, onboarding.Route } {
        worker.run()?
    }
}

/// Starts the workflow and waits for its result.
fn onboard(email: str) needs { durable.db.Connection, durable.host.Live } fails { durable.Infrastructure, durable.NotCompleted } {
    provide { durable.Client } {
        onboarding.trigger_and_wait(email)?
    }
    std.sys.Stdio.eprintln("Onboarding finished")
}

fn run() needs { durable.db.Connection, durable.host.Live, durable.Shutdown } fails { durable.Infrastructure } {
    race {
        onboard("ada@example.com") catch { durable.NotCompleted { message } => fail durable.Infrastructure { message }, _ => ? },
        durable.work(.{ concurrency: 2 }) { worker => try serve(worker) }?,
    }
}

pub fn main() fails { durable.Infrastructure } {
    provide { durable.host.Serving, durable.sqlite.File(FILE, .{}) } {
        let result = durable.host.with_signals() { move stop =>
            provide { durable.host.Signals(move stop) } { try run() }
        }?
        result?
    }
}
```

::

## Run the workflow

Build the program and run it:

```sh [Terminal]
blood build quickstart.main -o quickstart
./quickstart
```

```text [output]
Sending "Welcome to Acme" to ada@example.com
Sending "Tips for your first week" to ada@example.com
Onboarding finished
```

The second email is sent three seconds after the first. The program also creates the file `durable.sqlite` in the current folder.

## What each file does

| File | What it does |
| :--- | :--- |
| `onboarding.blood` | Defines the steps of the workflow, and the service `Email` that the workflow uses |
| `email.blood` | Implements `Email`. It prints each email instead of sending it |
| `main.blood` | Opens the SQLite database, which stores every [execution]{term}, step result and [store]{term}. Runs the worker, starts the workflow and waits for it to finish |

The functions in `main.blood` work together:

1. `onboarding.trigger_and_wait` saves a new execution in the database, and waits for its result. It does not run the workflow code itself.
2. `durable.work` starts the threads of the worker, and calls `serve` on each of them. The threads find executions that are ready to run, and run the workflow code for each [delivery]{term}.
3. `race` ends the program when `onboard` returns. It stops the worker first.
4. `with_signals` watches for SIGTERM and Ctrl-C. It passes `stop` to the application, which shares the request with each worker through `durable.host.Signals`.

The delivery ends when the workflow reaches `durable.Step.delay`, so the workflow uses no thread during the three seconds. The worker then starts a new delivery, which uses the saved result of `send-welcome` and runs `send-tips`.

## Services and layers

`Email` is a service, which says what can be called. A layer such as `Email.Printed` says how the call works. `provide` chooses the layers, so a test can use a different one.

The function `serve` provides the layers that each thread needs for itself:

| Layer | What it does |
| :--- | :--- |
| `durable.Worker` | Sets up the workflow runtime, including `durable.Stored`, which creates any missing tables |
| `Email.Printed` | Your own implementation of `Email` |
| `onboarding.Route` | Adds the workflow to the worker. `@derive(durable.Workflow)` writes this layer |

`main` provides the layers that all of the threads share:

| Layer | What it does |
| :--- | :--- |
| `durable.host.Serving` | Supplies threads, files, the clock and the system signal service |
| `durable.host.Signals(move stop)` | Supplies `durable.Shutdown` inside `with_signals` |
| `durable.sqlite.File(FILE, .{})` | Opens a shared connection to the database |

[Running a Program](../environments/running-a-program.md) explains the worker, and how to use Durable in a server.
