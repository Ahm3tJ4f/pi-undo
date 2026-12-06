import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import piUndo from "../src/index.ts"
import { CHANGES_ENTRY, type ChangesData } from "../src/types.ts"
import { createSandbox, FakePi, runGit, type Sandbox, type ToolCall } from "./harness.ts"

let sandbox: Sandbox
let pi: FakePi

async function startPi(options: { git?: boolean } = {}): Promise<void> {
  sandbox = createSandbox(options)
  pi = new FakePi(sandbox.project)
  piUndo(pi.api)
  await pi.start()
}

function file(name: string): string {
  return path.join(sandbox.project, name)
}

function read(name: string): string {
  return readFileSync(file(name), "utf8")
}

/** A call of the `write` tool that writes the content. */
function write(name: string, content: string): ToolCall {
  return {
    name: "write",
    input: { path: name, content },
    run: () => {
      mkdirSync(path.dirname(file(name)), { recursive: true })
      writeFileSync(file(name), content)
    },
  }
}

/** A call of the `bash` tool. `run` does what the command does. */
function bash(command: string, run: () => void): ToolCall {
  return { name: "bash", input: { command }, run }
}

beforeEach(() => {
  delete process.env.PI_SUBAGENT_CHILD
})

afterEach(async () => {
  await pi.emit("session_shutdown", { reason: "quit" })
  sandbox.remove()
})

test("undo reverts a file that the write tool changed and removes the message", async () => {
  await startPi()
  writeFileSync(file("a.txt"), "one\n")
  await pi.prompt("change a", [write("a.txt", "two\n")])

  await pi.command("undo")

  assert.equal(read("a.txt"), "one\n")
  assert.deepEqual(pi.userMessages(), [])
  assert.equal(pi.editorText, "change a")
  assert.match(pi.questions[0] ?? "", /Undo "change a"\?\n {2}M a\.txt {2}\+1 -1\nTotal: \+1\/-1 across 1 file/)
})

test("undo deletes a file that the message created, and the directory that becomes empty", async () => {
  await startPi()
  await pi.prompt("create", [write("new/dir/b.txt", "hello\n")])

  await pi.command("undo")

  assert.equal(existsSync(file("new")), false)
})

test("undo brings back a file that a shell command deleted", async () => {
  await startPi({ git: true })
  writeFileSync(file("keep.txt"), "important\n")
  runGit(sandbox.project, "add", ".")
  runGit(sandbox.project, "commit", "-qm", "init")
  await pi.prompt("clean up", [bash("rm keep.txt", () => rmSync(file("keep.txt")))])

  await pi.command("undo")

  assert.equal(read("keep.txt"), "important\n")
})

test("undo reverts what a shell command changed without naming the files", async () => {
  await startPi({ git: true })
  writeFileSync(file("tracked.txt"), "v1\n")
  runGit(sandbox.project, "add", ".")
  runGit(sandbox.project, "commit", "-qm", "init")
  await pi.prompt("run the script", [
    bash("npm run generate", () => {
      writeFileSync(file("tracked.txt"), "v2\n")
      writeFileSync(file("generated.txt"), "made by the script\n")
    }),
  ])

  await pi.command("undo")

  assert.equal(read("tracked.txt"), "v1\n")
  assert.equal(existsSync(file("generated.txt")), false)
})

test("a shell command in a directory without git is reverted too", async () => {
  await startPi()
  writeFileSync(file("notes.txt"), "old\n")
  await pi.prompt("update", [bash("./update.sh", () => writeFileSync(file("notes.txt"), "new\n"))])

  await pi.command("undo")

  assert.equal(read("notes.txt"), "old\n")
})

test("undo does not touch a file that the user changed and the agent did not", async () => {
  await startPi({ git: true })
  writeFileSync(file("agent.txt"), "a1\n")
  writeFileSync(file("mine.txt"), "m1\n")
  runGit(sandbox.project, "add", ".")
  runGit(sandbox.project, "commit", "-qm", "init")
  await pi.prompt("edit", [bash("sed -i s/a1/a2/ agent.txt", () => writeFileSync(file("agent.txt"), "a2\n"))])
  writeFileSync(file("mine.txt"), "my manual edit\n")

  await pi.command("undo")

  assert.equal(read("agent.txt"), "a1\n")
  assert.equal(read("mine.txt"), "my manual edit\n")
})

test("a manual edit before a shell command is not part of the undo", async () => {
  await startPi({ git: true })
  writeFileSync(file("mine.txt"), "m1\n")
  runGit(sandbox.project, "add", ".")
  runGit(sandbox.project, "commit", "-qm", "init")
  await pi.prompt("first", [bash("true", () => {})])
  writeFileSync(file("mine.txt"), "edited between messages\n")
  await pi.prompt("second", [bash("touch other.txt", () => writeFileSync(file("other.txt"), ""))])

  await pi.command("undo")

  assert.equal(read("mine.txt"), "edited between messages\n")
  assert.equal(existsSync(file("other.txt")), false)
})

test("redo brings the files and the message back", async () => {
  await startPi()
  writeFileSync(file("a.txt"), "one\n")
  await pi.prompt("change a", [write("a.txt", "two\n"), write("b.txt", "new\n")])
  await pi.command("undo")

  await pi.command("redo")

  assert.equal(read("a.txt"), "two\n")
  assert.equal(read("b.txt"), "new\n")
  assert.deepEqual(pi.userMessages(), ["change a"])
})

test("two undos revert the last two messages, and two redos bring them back in order", async () => {
  await startPi()
  await pi.prompt("first", [write("a.txt", "1\n")])
  await pi.prompt("second", [write("a.txt", "2\n")])

  await pi.command("undo")
  assert.equal(read("a.txt"), "1\n")
  await pi.command("undo")
  assert.equal(existsSync(file("a.txt")), false)
  assert.deepEqual(pi.userMessages(), [])

  await pi.command("redo")
  assert.equal(read("a.txt"), "1\n")
  assert.deepEqual(pi.userMessages(), ["first"])
  await pi.command("redo")
  assert.equal(read("a.txt"), "2\n")
  assert.deepEqual(pi.userMessages(), ["first", "second"])
})

test("a new message after an undo leaves nothing to redo", async () => {
  await startPi()
  await pi.prompt("first", [write("a.txt", "1\n")])
  await pi.command("undo")
  await pi.prompt("another", [write("b.txt", "b\n")])

  await pi.command("redo")

  assert.equal(pi.lastNotification(), "Nothing to redo")
  assert.equal(existsSync(file("a.txt")), false)
})

test("undo with nothing in the session says so", async () => {
  await startPi()

  await pi.command("undo")

  assert.equal(pi.lastNotification(), "Nothing to undo")
})

test("undo keeps the files when the user says no", async () => {
  await startPi()
  await pi.prompt("create", [write("a.txt", "1\n")])
  pi.confirmAnswer = false

  await pi.command("undo")

  assert.equal(read("a.txt"), "1\n")
  assert.deepEqual(pi.userMessages(), ["create"])
})

test("undo puts the files back when the conversation cannot move", async () => {
  await startPi()
  await pi.prompt("create", [write("a.txt", "1\n")])
  pi.navigationError = "the tree is busy"

  await pi.command("undo")

  assert.equal(read("a.txt"), "1\n")
  assert.deepEqual(pi.userMessages(), ["create"])
  assert.match(pi.lastNotification(), /could not move \(the tree is busy\)/)
})

test("the dialog names a file that changed after the message, and redo brings the newer content back", async () => {
  await startPi()
  await pi.prompt("create", [write("a.txt", "from the agent\n")])
  writeFileSync(file("a.txt"), "from the user\n")

  await pi.command("undo")
  assert.match(pi.questions[0] ?? "", /Changed again after the message\. These newer changes go away too: a\.txt/)
  assert.equal(existsSync(file("a.txt")), false)

  await pi.command("redo")
  assert.equal(read("a.txt"), "from the user\n")
})

test("a file that git ignores is reverted when a shell command names it", async () => {
  await startPi({ git: true })
  writeFileSync(file(".gitignore"), ".env\n")
  writeFileSync(file(".env"), "KEY=old\n")
  runGit(sandbox.project, "add", ".gitignore")
  runGit(sandbox.project, "commit", "-qm", "init")
  await pi.prompt("set the key", [bash("echo KEY=new > .env", () => writeFileSync(file(".env"), "KEY=new\n"))])

  await pi.command("undo")

  assert.equal(read(".env"), "KEY=old\n")
})

test("the changes of a turn are one session entry", async () => {
  await startPi()
  await pi.prompt("create", [write("a.txt", "1\n"), write("b.txt", "2\n")])

  const entries = pi.customEntries<ChangesData>(CHANGES_ENTRY)

  assert.equal(entries.length, 1)
  assert.deepEqual(entries[0]?.changes.map((change) => path.basename(change.path)).sort(), ["a.txt", "b.txt"])
})
