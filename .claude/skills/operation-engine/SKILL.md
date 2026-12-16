---
name: operation-engine
description: Use when adding or changing any dbpilot operation step that modifies a server, cluster, DNS or storage, or when handling lost SSH connections, timeouts, worker crashes, retries, resume, cluster locks or stuck "unknown" operations.
---

# Operation engine

**A lost connection tells you nothing about what happened on the server. Look before you act.**

## Every step has two parts

```ts
interface Step {
  key: string;
  run(): Promise<void>;                               // makes the change
  check(): Promise<'done' | 'not_done' | 'unsure'>;   // READ ONLY
}
```

`check()` changes nothing. Repair commands such as `dpkg --configure -a` or `rs.reconfig()` belong in `run()`, never in `check()`.

## What happens

| Event | Record | Next |
|---|---|---|
| Before `run()` | Step `running`, saved first | Call `run()` |
| `run()` returns | Nothing yet | Call `check()`. Only `done` counts as success |
| `check()` right after `run()` is `not_done` | Step and operation `failed` | Lock released. A person may retry |
| `check()` right after `run()` is `unsure` | Operation `needs_operator`, step stays `running` | Stop. A person decides |
| Connection lost or timeout | Operation `unknown`, step stays `running` | Wait for resume |
| Resume starts | Operation `running`, saved **before** any check | A second resume is refused. Steps change only while `running` |
| Resume, `check()` is `done` | Step `done` | Next step. Do **not** run again |
| Resume, `not_done` | Step `running` | Run it |
| Resume, `unsure` | Operation `needs_operator` | Stop. A person decides |
| Resume, server unreachable | Back to `unknown` or `needs_operator` | Try later |

`unsure` is a normal answer. Use it when the state is half-finished, a process is still working, or someone else may have changed things.

## Example: package install

```ts
async check() {
  if (await isRunning('apt-get|dpkg')) return 'unsure';
  const state = await dpkgState('percona-server-mongodb-server');
  if (state === 'installed' && (await version()) === wanted) return 'done';
  return state === 'absent' ? 'not_done' : 'unsure';   // half-installed
}
```

## Locks

- One active operation per cluster, enforced by a unique index. `unknown` and `needs_operator` **keep** the lock.
- Never clear a lock or edit a status by hand to unblock a cluster.

## Red flags

| Thought | Reality |
|---|---|
| "It is idempotent, so just run it again" | The first run may still be working. Check first |
| "Add a retry count" | Retries hide an unknown state |
| "Timeout means failed" | It means unknown |
| "Nobody will hit `unsure`" | Then return it and write the test |

## Tests for each step

Connection lost before, during and after the change. Resume with each `check()` answer. Error text with a secret in it is stored redacted.
