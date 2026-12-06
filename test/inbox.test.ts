import assert from "node:assert/strict"
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { findTopSessionId, Inbox } from "../src/inbox.ts"
import type { ChangeReport } from "../src/types.ts"

let root: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-undo-test-")))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function report(file: string): ChangeReport {
  return {
    changes: [
      { path: file, before: null, after: { blob: "a".repeat(40), mode: "100644" }, capturedAt: 1, observedAt: 2 },
    ],
  }
}

function inboxFileOf(inboxDir: string): string {
  const [name] = readdirSync(inboxDir)
  return path.join(inboxDir, name as string)
}

describe("Inbox", () => {
  test("a report that was appended is read, and the offset moves behind it", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    await inbox.append("s1", report("/p/a.txt"))
    const result = await inbox.read("s1", 0)
    assert.deepEqual(result.reports, [report("/p/a.txt")])
    assert.equal(result.offset, statSync(inboxFileOf(path.join(root, "inbox"))).size)
  })

  test("several reports are read in the order of appending", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    await inbox.append("s1", report("/p/a.txt"))
    await inbox.append("s1", report("/p/b.txt"))
    const result = await inbox.read("s1", 0)
    assert.deepEqual(
      result.reports.map((item) => item.changes[0]?.path),
      ["/p/a.txt", "/p/b.txt"],
    )
  })

  test("reading again from the new offset returns nothing", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    await inbox.append("s1", report("/p/a.txt"))
    const first = await inbox.read("s1", 0)
    const second = await inbox.read("s1", first.offset)
    assert.deepEqual(second, { reports: [], offset: first.offset })
  })

  test("a report that comes after an earlier read is the only one that the next read returns", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    await inbox.append("s1", report("/p/a.txt"))
    const first = await inbox.read("s1", 0)
    await inbox.append("s1", report("/p/b.txt"))
    const second = await inbox.read("s1", first.offset)
    assert.deepEqual(second.reports, [report("/p/b.txt")])
    assert.ok(second.offset > first.offset)
  })

  test("each session has its own inbox", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    await inbox.append("s1", report("/p/a.txt"))
    await inbox.append("s2", report("/p/b.txt"))
    assert.deepEqual((await inbox.read("s1", 0)).reports, [report("/p/a.txt")])
    assert.deepEqual((await inbox.read("s2", 0)).reports, [report("/p/b.txt")])
  })

  test("a session id with unusual characters stays inside the inbox directory", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    await inbox.append("../../evil/id", report("/p/a.txt"))
    assert.equal(readdirSync(path.join(root, "inbox")).length, 1)
    assert.deepEqual(readdirSync(root), ["inbox"])
    assert.equal((await inbox.read("../../evil/id", 0)).reports.length, 1)
  })

  test("a last line without a newline is not returned, and the offset stops before it", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    await inbox.append("s1", report("/p/a.txt"))
    const file = inboxFileOf(path.join(root, "inbox"))
    const complete = statSync(file).size
    const partial = JSON.stringify(report("/p/b.txt"))
    appendFileSync(file, partial.slice(0, 20))

    const first = await inbox.read("s1", 0)
    assert.deepEqual(first.reports, [report("/p/a.txt")])
    assert.equal(first.offset, complete)

    appendFileSync(file, `${partial.slice(20)}\n`)
    const second = await inbox.read("s1", first.offset)
    assert.deepEqual(second.reports, [report("/p/b.txt")])
  })

  test("a file with only a partial line returns nothing and keeps the offset", async () => {
    mkdirSync(path.join(root, "inbox"))
    writeFileSync(path.join(root, "inbox", "s1.jsonl"), '{"changes":')
    assert.deepEqual(await new Inbox(path.join(root, "inbox")).read("s1", 0), { reports: [], offset: 0 })
  })

  test("a file that is smaller than the offset is read from the start", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    await inbox.append("s1", report("/p/a.txt"))
    const result = await inbox.read("s1", 1_000_000)
    assert.deepEqual(result.reports, [report("/p/a.txt")])
    assert.equal(result.offset, statSync(inboxFileOf(path.join(root, "inbox"))).size)
  })

  test("a missing file returns the offset that was given", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    assert.deepEqual(await inbox.read("nobody", 42), { reports: [], offset: 42 })
  })

  test("lines that are broken JSON or not a report are skipped", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    await inbox.append("s1", report("/p/a.txt"))
    const file = inboxFileOf(path.join(root, "inbox"))
    appendFileSync(file, 'this is not json\n{"changes":"no array"}\n\n{"other":1}\n')
    await inbox.append("s1", report("/p/b.txt"))

    const result = await inbox.read("s1", 0)
    assert.deepEqual(
      result.reports.map((item) => item.changes[0]?.path),
      ["/p/a.txt", "/p/b.txt"],
    )
    assert.equal(result.offset, statSync(file).size)
  })

  test("a report with text that has a newline and non-ASCII characters is read back", async () => {
    const inbox = new Inbox(path.join(root, "inbox"))
    const unusual: ChangeReport = { changes: [], notes: ["Zeile eins\nZeile zwei: äöü 日本語"] }
    await inbox.append("s1", unusual)
    assert.deepEqual((await inbox.read("s1", 0)).reports, [unusual])
  })
})

describe("findTopSessionId", () => {
  const savedChild = process.env.PI_SUBAGENT_CHILD
  const savedParent = process.env.PI_SUBAGENT_PARENT_SESSION

  beforeEach(() => {
    delete process.env.PI_SUBAGENT_CHILD
    delete process.env.PI_SUBAGENT_PARENT_SESSION
  })

  afterEach(() => {
    restoreEnv("PI_SUBAGENT_CHILD", savedChild)
    restoreEnv("PI_SUBAGENT_PARENT_SESSION", savedParent)
  })

  function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }

  /** Writes a session file whose first line is the session header. */
  function sessionFile(file: string, id: string, parentSession?: string): string {
    mkdirSync(path.dirname(file), { recursive: true })
    const header = { type: "session", id, ...(parentSession ? { parentSession } : {}) }
    writeFileSync(file, `${JSON.stringify(header)}\n{"type":"message"}\n`)
    return file
  }

  /** The path where pi-subagents keeps the session file of a child run of `parentFile`. */
  function childPath(parentFile: string, run: string): string {
    return path.join(parentFile.replace(/\.jsonl$/, ""), run, "run-0", "session.jsonl")
  }

  test("a child session gives the id of its parent", async () => {
    const top = sessionFile(path.join(root, "top.jsonl"), "top-id")
    const child = sessionFile(childPath(top, "abc"), "child-id", top)
    assert.equal(await findTopSessionId(child, top), "top-id")
  })

  test("a grandchild session gives the id of the top session", async () => {
    const top = sessionFile(path.join(root, "top.jsonl"), "top-id")
    const child = sessionFile(childPath(top, "abc"), "child-id", top)
    const grandchild = sessionFile(childPath(child, "def"), "grandchild-id", child)
    assert.equal(await findTopSessionId(grandchild, child), "top-id")
  })

  test("a fork whose file is not in the directory of its parent is not a subagent", async () => {
    const parent = sessionFile(path.join(root, "parent.jsonl"), "parent-id")
    const fork = sessionFile(path.join(root, "fork.jsonl"), "fork-id", parent)
    assert.equal(await findTopSessionId(fork, parent), undefined)
  })

  test("a file in a directory whose name only starts like the parent file is not a subagent", async () => {
    const parent = sessionFile(path.join(root, "parent.jsonl"), "parent-id")
    const lookalike = sessionFile(path.join(root, "parent.jsonl-other", "session.jsonl"), "other-id", parent)
    assert.equal(await findTopSessionId(lookalike, parent), undefined)
  })

  test("a session without a parent is not a subagent", async () => {
    const top = sessionFile(path.join(root, "top.jsonl"), "top-id")
    assert.equal(await findTopSessionId(top, undefined), undefined)
    assert.equal(await findTopSessionId(undefined, undefined), undefined)
  })

  test("a parent file that cannot be read gives undefined", async () => {
    const parent = path.join(root, "gone.jsonl")
    assert.equal(await findTopSessionId(childPath(parent, "abc"), parent), undefined)
  })

  test("a parent file without a session header gives undefined", async () => {
    const parent = path.join(root, "broken.jsonl")
    writeFileSync(parent, '{"type":"message"}\n')
    assert.equal(await findTopSessionId(childPath(parent, "abc"), parent), undefined)
    writeFileSync(parent, "not json\n")
    assert.equal(await findTopSessionId(childPath(parent, "abc"), parent), undefined)
  })

  test("the child of a fork gives the id of the fork, which is the top session of the child", async () => {
    const original = sessionFile(path.join(root, "original.jsonl"), "original-id")
    const fork = sessionFile(path.join(root, "fork.jsonl"), "fork-id", original)
    const child = sessionFile(childPath(fork, "abc"), "child-id", fork)
    assert.equal(await findTopSessionId(child, fork), "fork-id")
  })

  test("the environment of pi-subagents names the top session when the files do not", async () => {
    process.env.PI_SUBAGENT_CHILD = "1"
    process.env.PI_SUBAGENT_PARENT_SESSION = "env-top-id"
    assert.equal(await findTopSessionId(undefined, undefined), "env-top-id")
  })

  test("the environment is ignored unless PI_SUBAGENT_CHILD is 1", async () => {
    process.env.PI_SUBAGENT_PARENT_SESSION = "env-top-id"
    assert.equal(await findTopSessionId(undefined, undefined), undefined)
    process.env.PI_SUBAGENT_CHILD = "0"
    assert.equal(await findTopSessionId(undefined, undefined), undefined)
  })

  test("the session files win over the environment", async () => {
    process.env.PI_SUBAGENT_CHILD = "1"
    process.env.PI_SUBAGENT_PARENT_SESSION = "env-top-id"
    const top = sessionFile(path.join(root, "top.jsonl"), "top-id")
    const child = sessionFile(childPath(top, "abc"), "child-id", top)
    assert.equal(await findTopSessionId(child, top), "top-id")
  })
})
