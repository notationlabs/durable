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
        Dep { name: "durable_sqlite", caps: [.Clock, .Fs, .Stdio] }
    ]
}
```

`caps` lists what each package may reach. `durable` itself may only use the clock, and the SQLite package may also use files.

## Project files

::code-tree{expand-all default-value="onboarding.blood"}

```blood [onboarding.blood]
namespace quickstart

@derive(durable.Activity)
pub service Email {
    fn send(to: str, subject: str) fails { durable.Stopped }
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

```blood [router.blood]
namespace quickstart

pub layer Workflows: durable.Router needs { Email, durable.Step } {
    fn deliver(delivery: durable.Delivery) -> durable.RunOutcome fails { durable.LeaseLost, durable.Infrastructure } {
        match delivery.workflow_id {
            "onboarding" => onboarding.deliver(delivery)?,
            _ => durable.unknown_workflow(delivery),
        }
    }
}
```

```blood [worker.blood]
namespace quickstart

/// Runs one task of the dispatcher, with its own connection to the database.
fn work(
    file: str,
    dispatcher: durable.Dispatcher,
    task: u64,
) needs { std.tasks.Tasks, std.sys.Fs, std.sys.Clock, std.sys.Random, std.sys.Stdio, std.Log } fails { durable.Infrastructure } {
    try {
        provide {
            durable_sqlite.File(file, .{}),
            durable.Clock.System,
            durable.Stored,
            durable.Step.Live,
            Email.Printed,
            Email.Recorded,
            Workflows,
        } {
            dispatcher.run(task)
        }
    } catch {
        durable.Infrastructure { message } => fail durable.Infrastructure { message },
        e => fail durable.storage_failed(e),
    }
}

/// Runs all of the tasks, until the program cancels them or the database fails.
pub fn work_all(
    file: str,
    dispatcher: durable.Dispatcher,
) needs { std.tasks.Tasks, std.sys.Fs, std.sys.Clock, std.sys.Random, std.sys.Stdio, std.Log } fails { durable.Infrastructure } {
    let ended = std.tasks.all_n(dispatcher.tasks(), dispatcher.tasks()) { task => try work(file, dispatcher, task) }
    let _ = move ended?
}
```

```blood [main.blood]
namespace quickstart

const FILE: str = "durable.sqlite"

/// Starts the workflow, waits for its result, and returns a message for the user.
fn run_onboarding(file: str) -> str needs { std.tasks.Tasks, std.sys.Fs, std.sys.Clock, std.sys.Random } fails { durable.Infrastructure } {
    let trigger = durable.Trigger {
        workflow_id: "onboarding",
        params: onboarding.params("ada@example.com"),
    }
    try {
        let outcome = provide { durable_sqlite.File(file, .{}), durable.Clock.System, durable.Stored } {
            durable.trigger_and_wait(trigger)?
        }
        onboarding.result(outcome)?
        "Onboarding finished"
    } catch {
        durable.Infrastructure { message } => fail durable.Infrastructure { message },
        durable.TriggerError { message, .. } => message,
        durable.NoResult.Failed(failure) => "Onboarding failed: ${failure.name}",
        durable.NoResult.Cancelled { .. } | durable.NoResult.Unfinished => "Onboarding was cancelled",
        durable.ExecutionPruned { .. } => "Onboarding ended, but its result was deleted",
        std.tasks.Cancelled {} => "The program was stopped",
        e => fail durable.storage_failed(e),
    }
}

pub fn main() -> u8 {
    provide { std.sys.Host, std.tasks.PoolTasks, std.Log.Null } {
        let dispatcher = durable.Dispatcher.new(.{ concurrency: 2 })
        defer durable.Dispatcher.close(move dispatcher)
        let message = race {
            run_onboarding(FILE)?,
            {
                work_all(FILE, dispatcher)?
                "The dispatcher stopped"
            },
        } catch {
            durable.Infrastructure { message } => {
                std.sys.Stdio.eprintln(message)
                return 1
            },
        }
        std.sys.Stdio.eprintln(message)
        0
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
| `router.blood` | Gives each workflow the ID that you use to start it |
| `worker.blood` | Opens the SQLite database and runs the workflow code |
| `main.blood` | Starts the dispatcher and the workflow, and waits for the workflow to finish |

The parts work together:

1. `durable.trigger_and_wait` saves a new [execution]{term} in the database, and waits for its outcome. It does not run the workflow code itself.
2. The tasks of the `Dispatcher` find executions that are ready to run, and run the workflow for each [delivery]{term}.
3. `race` ends the program when `run_onboarding` returns. It cancels the dispatcher's tasks first.

The delivery ends when the workflow reaches `durable.Step.delay`, so the workflow uses no task during the three seconds. The dispatcher then starts a new delivery, which uses the saved result of the first email and sends the second one.

## Layers

`provide` chooses how each service is implemented. The function `work` needs these layers:

| Layer | What it does |
| :--- | :--- |
| `durable_sqlite.File(file, .{})` | Opens the database, and creates its tables |
| `durable.Clock.System` | Gives Durable the time |
| `durable.Stored` | Keeps executions, leases and step records in the database |
| `durable.Step.Live` | Runs the steps of the current delivery |
| `Email.Printed` | Your own implementation of `Email` |
| `Email.Recorded` | Records each result of the layer above it, so that a replay doesn't send the email again. The derive writes it |
| `Workflows` | Finds the workflow for each execution |

> [!CAUTION]
> `Email.Recorded` has to come after your own layer. If you leave it out, the workflow still compiles, but it sends every email again in each delivery.

Every task has its own layers, because `durable.Step.Live` keeps the state of one delivery.

## Compared with TypeScript

- Workflow code runs on a thread in the same process, and not in a worker process. [Running a program](../environments/running-a-program.md) explains what that means for a crash.
- The program chooses its layers itself, so `worker.blood` is longer than the files for the runtime, the worker and the client in TypeScript.
