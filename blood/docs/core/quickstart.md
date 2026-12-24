# Quickstart

In this guide, you run a workflow that sends an email, waits three seconds, and then sends another email.

You need Blood 0.0.19, and Clang 16 or newer.

## Install

Durable for Blood is not published as a package yet, so you work in a copy of the Durable repository. The quickstart is the package [`blood/docs/code/quickstart`](../code/quickstart).

A program that uses Durable with SQLite has these dependencies in its manifest:

```blood [package.blood]
Package {
    name: "quickstart"
    deps: [
        Dep { name: "durable", caps: [.Clock] }
        Dep { name: "durable_host", caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio] }
        Dep { name: "durable_sqlite", caps: [.Clock, .Fs, .Stdio] }
    ]
}
```

`caps` lists what each package may reach. `durable` itself may only use the clock. `durable_host` starts threads and receives the signals that stop the program, so it may use more.

## Project files

::code-tree{expand-all default-value="onboarding.blood"}

```blood [onboarding.blood]
namespace quickstart

@derive(durable.Activity)
pub service Email {
    fn send(to: str, subject: str) fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}

@derive(durable.Workflow)
pub fn onboarding(email: str) needs { Email, durable.Step } fails { durable.Stopped } {
    Email.send(email, "Welcome to Acme")?
    durable.Step.delay(3_000)?
    Email.send(email, "Tips for your first week")?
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
fn serve(worker: durable.Dispatcher) needs { durable_db.Connection, durable_host.Serving } fails { durable.Infrastructure } {
    provide { durable.Worker, Email.Printed, Email.Recorded, onboarding.Route } {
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

pub fn main() fails { durable.Infrastructure, durable.NotCompleted } {
    provide { durable_host.Serving, durable_sqlite.File(FILE, .{}) } {
        race {
            onboard("ada@example.com")?,
            durable.work(.{ concurrency: 2 }) { worker => try serve(worker) }?,
        }
    }
}
```

::

## Run the workflow

Build the program from the folder `blood`, and run it:

```sh [Terminal]
blood build quickstart.main -o /tmp/quickstart
/tmp/quickstart
```

```text [output]
Sending "Welcome to Acme" to ada@example.com
Sending "Tips for your first week" to ada@example.com
Onboarding finished
```

The second email is sent three seconds after the first. The program also makes the file `durable.sqlite` in the current folder.

## What each file does

| File | What it does |
| :--- | :--- |
| `onboarding.blood` | Defines the steps of the workflow, and the service `Email` that it uses |
| `email.blood` | Implements `Email`. It prints each email instead of sending it |
| `main.blood` | Runs the workflow code in a worker, starts the workflow, and waits for it to finish |

The parts work together:

1. `onboarding.trigger_and_wait` saves a new [execution]{term} in the database, and waits for its result. It does not run the workflow code itself.
2. `durable.work` starts a worker with several threads, and calls `serve` on each of them. They find executions that are ready to run, and run the workflow for each [delivery]{term}.
3. `race` ends the program when `onboard` returns. It stops the worker first.

The delivery ends when the workflow reaches `durable.Step.delay`, so the workflow uses no thread during the three seconds. The worker then starts a new delivery, which uses the saved result of the first email and sends the second one.

## Layers

`provide` chooses how each service is implemented. The function `serve` provides these layers:

| Layer | What it does |
| :--- | :--- |
| `durable.Worker` | A bundle with everything that Durable needs to run workflows |
| `Email.Printed` | Your own implementation of `Email` |
| `Email.Recorded` | Records each result of the layer before it, so that a replay doesn't send the email again. The derive writes it |
| `onboarding.Route` | Adds the workflow to the worker. The derive writes it |

`main` provides the layers that all of the threads share:

| Layer | What it does |
| :--- | :--- |
| `durable_host.Serving` | A bundle that gives the program its threads, files and clock, and lets SIGTERM and Ctrl-C stop the worker. The part without the signals is the bundle `durable_host.Live`, which is enough for `onboard` |
| `durable_sqlite.File(FILE, .{})` | Opens the database, and creates its tables |

> [!NOTE]
> `Email.Recorded` has to come after your own layer. If you leave it out, the program compiles, but the worker stops at the start with a message that names the missing layer.

Every thread has its own layers from `serve`, because the state of a delivery belongs to one thread. Blood wants these layers in a function such as `serve`, and not in the closure of `durable.work`. The database connection is shared, which is faster than a connection for each thread.

## Compared with TypeScript

- Workflow code runs on a thread in the same process, and not in a worker process. [Running a program](../environments/running-a-program.md) explains what that means for a crash.
- `main.blood` takes the place of the files for the runtime, the worker, the dispatcher and the client.
- Every activity has the line `fn is_recorded() -> bool { false }`. [Steps](./steps.md#the-layer-that-records) explains it.
