# Quickstart

In this guide, you run a workflow that sends an email, waits three seconds, and then sends another email.

You need Blood 0.0.23, and Clang 16 or newer.

## Install

The example uses the packages in a checkout of the Durable repository. Its files are in `blood/docs/code/quickstart`. From the repository root, fetch the dependencies pinned in `package.lock`.

```sh [Terminal]
cd blood
blood pkg fetch
```

A program that uses Durable with SQLite has these dependencies in its manifest:

```blood [package.blood]
Package {
    name: "quickstart"
    deps: [
        Dep { name: "durable", caps: [.Clock, .Random, .Scheduler] }
        Dep { name: "durable_host", caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio] }
        Dep { name: "durable_sqlite", caps: [.Clock, .Fs, .Random, .Scheduler, .Stdio] }
    ]
}
```

`caps` lists what each package may use. `durable` uses the clock for deadlines, random numbers for generated IDs and the task scheduler for concurrent work. `durable_sqlite` also needs file access. The application installs the system services it wants to make available.

## Project setup

The project has these files besides the manifest:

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
fn serve(worker: durable.Dispatcher) needs { durable_db.Connection, durable_host.Live, durable.Shutdown } fails { durable.Infrastructure } {
    provide { durable.Worker, Email.Printed, onboarding.Route } {
        worker.run()?
    }
}

/// Starts the workflow and waits for its result.
fn onboard(email: str) needs { durable_db.Connection, durable_host.Live } fails { durable.Infrastructure, durable.NotCompleted } {
    provide { durable.Client } {
        onboarding.trigger_and_wait(email)?
    }
    std.sys.Stdio.eprintln("Onboarding finished")
}

fn run() needs { durable_db.Connection, durable_host.Live, durable.Shutdown } fails { durable.Infrastructure } {
    race {
        onboard("ada@example.com") catch { durable.NotCompleted { message } => fail durable.Infrastructure { message }, _ => ? },
        durable.work(.{ concurrency: 2 }) { worker => try serve(worker) }?,
    }
}

pub fn main() fails { durable.Infrastructure } {
    provide { durable_host.Serving, durable_sqlite.File(FILE, .{}) } {
        let result = durable_host.with_signals() { move stop =>
            provide { durable_host.Signals(move stop) } { try run() }
        }?
        result?
    }
}
```

::

## Run the workflow

Build the program from the folder `blood` of the repository, and run it:

```sh [Terminal]
blood build quickstart.main -o /tmp/quickstart
/tmp/quickstart
```

```text [output]
Sending "Welcome to Acme" to ada@example.com
Sending "Tips for your first week" to ada@example.com
Onboarding finished
```

The second email is sent three seconds after the first. The program also creates the file `durable.sqlite` in the current folder.

## Use Durable in a separate project

Blood fetches packages from Git. Choose a revision of Durable that contains the Blood workspace. In a new directory outside the repository, copy `onboarding.blood`, `email.blood` and `main.blood` from this example. Use this `package.blood` for the standalone project.

```blood [standalone/package.blood]
Package {
    name: "quickstart"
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
            name: "durable_sqlite"
            source: .Git { url: "https://github.com/notationlabs/durable.git", branch: "main", path: "blood/packages/sqlite" }
            caps: [.Clock, .Fs, .Random, .Scheduler, .Stdio]
        }
    ]
    grants: [
        Grant { via: ["durable", "durable_db"], caps: [.Clock] }
        Grant { via: ["durable", "sql"], caps: [.Clock] }
        Grant { via: ["durable_sqlite", "bsqlite"], caps: [.Clock, .Fs, .Stdio] }
    ]
}
```

This manifest resolves `main` when you create the lock file. For a specific release, replace all three `branch: "main"` entries with `rev: "…"` using the same full commit ID. The grants cover the database and SQL packages that Durable imports. The application installs the live host services in `main`.

```sh [Terminal]
blood pkg lock
blood build quickstart.main -o quickstart
./quickstart
```

Commit the generated `package.lock` with your project. Other checkouts can then run `blood pkg fetch` to use the same code.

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
4. `with_signals` watches for SIGTERM and Ctrl-C. It passes `stop` to the application, which shares the request with each worker through `durable_host.Signals`.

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
| `durable_host.Serving` | Supplies threads, files, the clock and the system signal service |
| `durable_host.Signals(move stop)` | Supplies `durable.Shutdown` inside `with_signals` |
| `durable_sqlite.File(FILE, .{})` | Opens a shared connection to the database |

[Running a Program](../environments/running-a-program.md) explains the worker, and how to use Durable in a server.
