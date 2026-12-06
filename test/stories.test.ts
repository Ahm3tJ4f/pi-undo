import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import piUndo from "../src/index.ts"
import { CHANGES_ENTRY, type ChangesData, LEGACY_CHECKPOINT_ENTRY, UNDONE_ENTRY } from "../src/types.ts"
import { createSandbox, FakePi, runGit, type Sandbox, type ToolCall } from "./harness.ts"

let sandbox: Sandbox
let pi: FakePi
/** Every FakePi of the test. All of them shut down at the end. */
let started: FakePi[]

/** Creates a fake pi in the project directory with the extension loaded. It is not started yet. */
function launch(): FakePi {
  const instance = new FakePi(sandbox.project)
  piUndo(instance.api)
  started.push(instance)
  return instance
}

async function startPi(options: { git?: boolean; config?: object } = {}): Promise<void> {
  sandbox = createSandbox(options)
  if (options.config) writeFileSync(path.join(sandbox.agentDir, "pi-undo.json"), JSON.stringify(options.config))
  started = []
  pi = launch()
  await pi.start()
}

/** Stops the running pi and starts a new one on the same session, like a restart of pi. */
async function restartPi(): Promise<void> {
  const previous = pi
  await previous.emit("session_shutdown", { reason: "quit" })
  pi = launch()
  await pi.resumeFrom(previous)
}

function file(name: string): string {
  return path.join(sandbox.project, name)
}

function read(name: string): string {
  return readFileSync(file(name), "utf8")
}

function put(name: string, content: string): void {
  mkdirSync(path.dirname(file(name)), { recursive: true })
  writeFileSync(file(name), content)
}

function commitAll(): void {
  runGit(sandbox.project, "add", "-A")
  runGit(sandbox.project, "commit", "-qm", "commit")
}

/** A call of a tool that writes the file. The tool name is `write` unless another one is given. */
function write(name: string, content: string, toolName = "write"): ToolCall {
  return {
    name: toolName,
    input: { path: name, content },
    run: () => put(name, content),
  }
}

/** A call of the `bash` tool. `run` does what the command does. */
function bash(command: string, run: () => void): ToolCall {
  return { name: "bash", input: { command }, run }
}

function changeEntries(instance: FakePi): ChangesData[] {
  return instance.customEntries<ChangesData>(CHANGES_ENTRY)
}

beforeEach(() => {
  delete process.env.PI_SUBAGENT_CHILD
})

afterEach(async () => {
  for (const instance of started) await instance.emit("session_shutdown", { reason: "quit" })
  sandbox.remove()
})

test("/diff shows the files and the total and changes nothing", async () => {
  await startPi()
  put("a.txt", "one\n")
  await pi.prompt("change files", [write("a.txt", "two\nthree\n"), write("b.txt", "new\n")])
  const entryCount = pi.entries.length

  await pi.command("diff")

  const shown = pi.lastNotification()
  assert.match(shown, /^Changes since "change files":\n/)
  assert.match(shown, / M a\.txt {2}\+2 -1/)
  assert.match(shown, / A b\.txt {2}\+1/)
  assert.match(shown, /Total: \+3\/-1 across 2 files/)
  assert.equal(read("a.txt"), "two\nthree\n")
  assert.equal(read("b.txt"), "new\n")
  assert.deepEqual(pi.userMessages(), ["change files"])
  assert.equal(pi.entries.length, entryCount)
  assert.deepEqual(pi.questions, [])
})

test("undo while the agent still runs stops the agent first and then undoes", async () => {
  await startPi()
  put("a.txt", "one\n")
  await pi.prompt("change a", [write("a.txt", "two\n")])
  pi.idle = false

  await pi.command("undo")

  assert.equal(pi.aborts, 1)
  assert.equal(read("a.txt"), "one\n")
  assert.deepEqual(pi.userMessages(), [])
})

test("undo while a shell command runs reverts what the command changed before it was stopped", async () => {
  await startPi({ git: true })
  put("a.txt", "one\n")
  commitAll()
  let undo: Promise<void> | undefined
  const stoppedCommand = bash("make early && sleep 100 && make late", () => {
    put("early.txt", "early\n")
    undo = pi.command("undo")
  })

  await pi.prompt("build it", [stoppedCommand], [write("a.txt", "never written\n")])
  await undo

  assert.equal(pi.aborts, 1)
  assert.equal(existsSync(file("early.txt")), false)
  assert.equal(read("a.txt"), "one\n")
  assert.deepEqual(pi.userMessages(), [])
})

test("no to the question of an undo that stopped the agent keeps the files and says that the agent is stopped", async () => {
  await startPi()
  put("a.txt", "one\n")
  await pi.prompt("change a", [write("a.txt", "two\n")])
  pi.idle = false
  pi.confirmAnswer = false

  await pi.command("undo")

  assert.equal(read("a.txt"), "two\n")
  assert.deepEqual(pi.userMessages(), ["change a"])
  assert.equal(pi.lastNotification(), "Nothing is undone. The agent is stopped.")
})

test("undo keeps a text that is already in the editor", async () => {
  await startPi()
  await pi.prompt("change a", [write("a.txt", "one\n")])
  pi.editorText = "my draft"

  await pi.command("undo")

  assert.equal(pi.editorText, "my draft")
  assert.deepEqual(pi.userMessages(), [])
})

test("undo of a message that changed no files removes the message and does not ask", async () => {
  await startPi()
  put("a.txt", "one\n")
  await pi.prompt("what is in a?", [{ name: "read", input: { path: "a.txt" }, run: () => {} }])

  await pi.command("undo")

  assert.deepEqual(pi.questions, [])
  assert.deepEqual(pi.userMessages(), [])
  assert.equal(pi.editorText, "what is in a?")
  assert.equal(pi.lastNotification(), "Removed the last message. /redo brings it back.")
  assert.equal(read("a.txt"), "one\n")
})

test("undo keeps an empty directory that existed before the message and removes the directories of the agent", async () => {
  await startPi({ git: true })
  mkdirSync(file("out"))
  await sleep(20)
  const makeFiles = bash("mkdir -p out/sub && echo y > out/sub/y.txt", () => put("out/sub/y.txt", "y\n"))
  await pi.prompt("make files", [write("out/x.txt", "x\n"), makeFiles])

  await pi.command("undo")
  assert.deepEqual(readdirSync(file("out")), [])

  await pi.command("redo")
  assert.equal(read("out/sub/y.txt"), "y\n")
  await pi.command("undo")
  assert.deepEqual(readdirSync(file("out")), [])
})

test("a scan skips the paths that match the exclude patterns of the config", async () => {
  await startPi({ config: { exclude: ["*.gen"] } })
  const generate = bash("./generate", () => {
    put("a.gen", "generated\n")
    put("b.txt", "made\n")
  })
  await pi.prompt("generate files", [generate])

  await pi.command("undo")

  assert.equal(read("a.gen"), "generated\n")
  assert.equal(existsSync(file("b.txt")), false)
})

test("redo works after pi restarted", async () => {
  await startPi()
  put("a.txt", "one\n")
  await pi.prompt("change a", [write("a.txt", "two\n"), write("b.txt", "new\n")])
  await pi.command("undo")

  await restartPi()
  await pi.command("redo")

  assert.equal(read("a.txt"), "two\n")
  assert.equal(read("b.txt"), "new\n")
  assert.deepEqual(pi.userMessages(), ["change a"])
})

test("undo works after pi restarted", async () => {
  await startPi({ git: true })
  put("a.txt", "one\n")
  commitAll()
  await pi.prompt("change a", [write("a.txt", "two\n"), bash("touch b.txt", () => put("b.txt", ""))])

  await restartPi()
  await pi.command("undo")

  assert.equal(read("a.txt"), "one\n")
  assert.equal(existsSync(file("b.txt")), false)
  assert.deepEqual(pi.userMessages(), [])
})

test("a steering message is its own undo unit", async () => {
  await startPi()
  await pi.prompt("first", [write("a.txt", "from the first message\n")], "steer", [
    write("b.txt", "from the steering message\n"),
  ])

  await pi.command("undo")

  assert.equal(read("a.txt"), "from the first message\n")
  assert.equal(existsSync(file("b.txt")), false)
  assert.deepEqual(pi.userMessages(), ["first"])
  assert.equal(pi.editorText, "steer")

  await pi.command("undo")

  assert.equal(existsSync(file("a.txt")), false)
})

test("parallel tool calls on one file give one change from the first state to the last", async () => {
  await startPi()
  put("a.txt", "original\n")

  await pi.prompt("write twice", [write("a.txt", "first\n"), write("a.txt", "second\n")])

  const changes = changeEntries(pi).flatMap((entry) => entry.changes)
  assert.equal(changes.length, 1)
  assert.equal(read("a.txt"), "second\n")
  await pi.command("undo")
  assert.equal(read("a.txt"), "original\n")
})

test("a tool call without a result event is recorded at the end of the turn", async () => {
  await startPi()
  put("a.txt", "original\n")
  const stoppedWrite = { ...write("a.txt", "half done\n"), stopped: true }

  await pi.prompt("write and stop", [stoppedWrite])

  assert.equal(changeEntries(pi).flatMap((entry) => entry.changes).length, 1)
  await pi.command("undo")
  assert.equal(read("a.txt"), "original\n")
})

test("a custom tool with a path argument is reverted", async () => {
  await startPi()
  put("a.txt", "old\n")

  await pi.prompt("use the mcp tool", [write("a.txt", "new\n", "mcp_write"), write("sub/b.txt", "b\n", "mcp_write")])
  await pi.command("undo")

  assert.equal(read("a.txt"), "old\n")
  assert.equal(existsSync(file("sub/b.txt")), false)
})

test("a tool of another extension that changes files without their names is reverted", async () => {
  await startPi({ git: true })
  put("a.txt", "old\n")
  commitAll()
  const formatter: ToolCall = {
    name: "format_project",
    input: { style: "strict" },
    run: () => {
      put("a.txt", "formatted\n")
      put("report.txt", "1 file\n")
    },
  }

  await pi.prompt("format everything", [formatter])
  await pi.command("undo")

  assert.equal(read("a.txt"), "old\n")
  assert.equal(existsSync(file("report.txt")), false)
})

test("what the user changes while a tool asks a question is not a change of the agent", async () => {
  await startPi({ git: true })
  put("a.txt", "old\n")
  put("notes.txt", "notes\n")
  commitAll()
  const question: ToolCall = {
    name: "ask_user_question",
    input: { questions: [] },
    run: () => put("notes.txt", "the user writes while the question is open\n"),
  }

  await pi.prompt("ask me, then change a", [question], [write("a.txt", "new\n")])
  await pi.command("undo")

  assert.equal(read("a.txt"), "old\n")
  assert.equal(read("notes.txt"), "the user writes while the question is open\n")
})

test("a tool whose author says that it only reads starts no scan", async () => {
  await startPi({ git: true })
  put("notes.txt", "notes\n")
  commitAll()
  pi.tools.push({ name: "web_search", annotations: { readOnlyHint: true } })
  const search: ToolCall = {
    name: "web_search",
    input: { query: "pi" },
    run: () => put("notes.txt", "the user writes while the search runs\n"),
  }

  await pi.prompt("search the web", [search])

  assert.deepEqual(changeEntries(pi), [])
})

test("a read-only tool records nothing and the session gets no changes entry", async () => {
  await startPi()
  put("a.txt", "one\n")

  await pi.prompt("look at it", [{ name: "read", input: { path: "a.txt" }, run: () => {} }])

  assert.deepEqual(
    pi.entries.filter((entry) => entry.type === "custom" && entry.customType === CHANGES_ENTRY),
    [],
  )
})

test("a directory that a shell command names and makes is not listed as a file that was not saved", async () => {
  await startPi()
  const command = bash("mkdir -p sub && echo new > sub/made.txt", () => put("sub/made.txt", "new\n"))

  await pi.prompt("make it", [command])
  const unsaved = changeEntries(pi).flatMap((entry) => entry.unsaved ?? [])
  await pi.command("undo")

  assert.deepEqual(unsaved, [])
  assert.equal(existsSync(file("sub")), false)
})

test("a file that a shell command replaces with a directory comes back", async () => {
  await startPi()
  put("thing", "a file\n")
  const command = bash("rm thing && mkdir thing && echo inner > thing/inner.txt", () => {
    rmSync(file("thing"))
    put("thing/inner.txt", "inner\n")
  })

  await pi.prompt("make thing a directory", [command])
  await pi.command("undo")

  assert.equal(read("thing"), "a file\n")
  await pi.command("redo")
  assert.equal(read("thing/inner.txt"), "inner\n")
})

test("a session that is only in memory scans the directory where pi runs", async () => {
  sandbox = createSandbox({ git: true })
  started = []
  put("sub/a.txt", "one\n")
  commitAll()
  pi = launch()
  pi.sessionDir = ""
  const directoryOfTheTests = process.cwd()
  process.chdir(file("sub"))
  try {
    await pi.start()
    await pi.prompt("generate", [bash("make generate", () => put("sub/generated.txt", "new\n"))])
  } finally {
    process.chdir(directoryOfTheTests)
  }

  await pi.command("undo")

  assert.equal(existsSync(file("sub/generated.txt")), false)
})

test("the session files of pi inside the project are not changes of the agent", async () => {
  sandbox = createSandbox({ git: true })
  started = []
  put("a.txt", "one\n")
  commitAll()
  pi = launch()
  pi.sessionDir = file("sessions")
  await pi.start()
  const command = bash("make build", () => {
    put("sessions/session.jsonl", "pi writes its session while the command runs\n")
    put("built.txt", "new\n")
  })

  await pi.prompt("build", [command])

  const changed = changeEntries(pi).flatMap((entry) => entry.changes.map((change) => change.path))
  assert.deepEqual(changed, [file("built.txt")])
})

test("a shell command that names a file outside the project is reverted", async () => {
  await startPi()
  const outside = path.join(path.dirname(sandbox.project), "outside")
  mkdirSync(outside)
  const target = path.join(outside, "notes.txt")
  writeFileSync(target, "old\n")

  await pi.prompt("write the notes", [bash(`echo new > ${target}`, () => writeFileSync(target, "new\n"))])
  await pi.command("undo")

  assert.equal(readFileSync(target, "utf8"), "old\n")
})

test("a file that the write tool writes through a symbolic link is reverted and the link stays", async () => {
  await startPi()
  put("target.txt", "original\n")
  symlinkSync("target.txt", file("link"))

  await pi.prompt("write the link", [write("link", "through the link\n")])
  assert.equal(read("target.txt"), "through the link\n")
  await pi.command("undo")

  assert.equal(read("target.txt"), "original\n")
  assert.equal(lstatSync(file("link")).isSymbolicLink(), true)
  assert.equal(readlinkSync(file("link")), "target.txt")
})

test("an edit of an executable file keeps the executable bit after undo and redo", async () => {
  await startPi()
  put("run.sh", "#!/bin/sh\necho old\n")
  chmodSync(file("run.sh"), 0o755)
  const edit: ToolCall = {
    name: "edit",
    input: { path: "run.sh" },
    run: () => writeFileSync(file("run.sh"), "#!/bin/sh\necho new\n"),
  }
  const isExecutable = () => (statSync(file("run.sh")).mode & 0o111) !== 0

  await pi.prompt("edit the script", [edit])
  await pi.command("undo")
  assert.equal(read("run.sh"), "#!/bin/sh\necho old\n")
  assert.equal(isExecutable(), true)
  await pi.command("redo")

  assert.equal(read("run.sh"), "#!/bin/sh\necho new\n")
  assert.equal(isExecutable(), true)
})

test("undo reverts the work of a subagent that ran during the message of its parent", async () => {
  await startPi()
  const child = await launchSubagent()
  put("a.txt", "one\n")
  const runSubagent: ToolCall = {
    name: "subagent",
    input: { agent: "worker" },
    run: () => child.prompt("child task", [write("a.txt", "changed by the child\n"), write("c.txt", "child file\n")]),
  }

  await pi.prompt("delegate", [runSubagent])
  await pi.command("undo")

  assert.equal(read("a.txt"), "one\n")
  assert.equal(existsSync(file("c.txt")), false)
  assert.deepEqual(pi.userMessages(), [])
})

test("undo reverts the work of a subagent that ran after the message of its parent ended", async () => {
  await startPi()
  const child = await launchSubagent()
  put("a.txt", "one\n")
  await pi.prompt("delegate", [])
  assert.deepEqual(changeEntries(pi), [])

  await child.prompt("child task", [write("a.txt", "changed by the child\n")])
  await pi.command("undo")

  assert.match(pi.questions[0] ?? "", /M a\.txt/)
  assert.equal(read("a.txt"), "one\n")
})

test("undo of the first message works, and the next message starts from the position before it", async () => {
  await startPi()
  await pi.prompt("first", [write("a.txt", "1\n")])
  const firstMessage = pi.branch().find((entry) => entry.type === "message" && entry.message.role === "user")

  await pi.command("undo")
  assert.equal(existsSync(file("a.txt")), false)
  assert.deepEqual(pi.userMessages(), [])
  await pi.prompt("second", [write("b.txt", "2\n")])

  assert.deepEqual(pi.userMessages(), ["second"])
  assert.equal(
    pi.branch().some((entry) => entry.id === firstMessage?.id),
    false,
  )
  await pi.command("undo")
  assert.equal(existsSync(file("b.txt")), false)
  await pi.command("undo")
  assert.equal(pi.lastNotification(), "Nothing to undo")
})

test("files that the user changed and the agent did not are untouched by undo and by redo", async () => {
  await startPi({ git: true })
  put("agent.txt", "a1\n")
  put("mine.txt", "m1\n")
  commitAll()
  await pi.prompt("edit", [bash("sed -i s/a1/a2/ agent.txt", () => put("agent.txt", "a2\n"))])
  put("mine.txt", "my edit before the undo\n")

  await pi.command("undo")
  assert.equal(read("agent.txt"), "a1\n")
  assert.equal(read("mine.txt"), "my edit before the undo\n")

  put("mine.txt", "my edit before the redo\n")
  await pi.command("redo")

  assert.equal(read("agent.txt"), "a2\n")
  assert.equal(read("mine.txt"), "my edit before the redo\n")
  assert.deepEqual(
    pi.questions.filter((question) => question.startsWith("Redo?")),
    [],
  )
})

test("redo asks first when the user changed a reverted file again, and no leaves everything as it is", async () => {
  await startPi()
  put("a.txt", "one\n")
  await pi.prompt("change a", [write("a.txt", "from the agent\n")])
  await pi.command("undo")
  put("a.txt", "changed again by the user\n")
  pi.confirmAnswer = false

  await pi.command("redo")

  assert.match(pi.questions.at(-1) ?? "", /^Redo\?\n[\s\S]*Changed again after the undo/)
  assert.equal(read("a.txt"), "changed again by the user\n")
  assert.deepEqual(pi.userMessages(), [])

  pi.confirmAnswer = true
  await pi.command("redo")

  assert.equal(read("a.txt"), "from the agent\n")
  assert.deepEqual(pi.userMessages(), ["change a"])
})

test("undo without a user interface does not ask and still undoes", async () => {
  await startPi()
  put("a.txt", "one\n")
  await pi.prompt("change a", [write("a.txt", "two\n")])
  pi.hasUI = false

  await pi.command("undo")

  assert.deepEqual(pi.questions, [])
  assert.equal(read("a.txt"), "one\n")
  assert.deepEqual(pi.userMessages(), [])
})

test("a message from the old version is undone as conversation only, and the notification says so", async () => {
  await startPi()
  put("a.txt", "one\n")
  await pi.prompt("old style message")
  pi.appendCustomEntry(LEGACY_CHECKPOINT_ENTRY, { id: "old" })

  await pi.command("undo")

  assert.deepEqual(pi.userMessages(), [])
  assert.equal(read("a.txt"), "one\n")
  assert.match(pi.lastNotification(), /older version of pi-undo/)
  assert.equal(pi.customEntries(UNDONE_ENTRY).length, 1)
})

test("redo without an undo says that there is nothing to redo", async () => {
  await startPi()
  await pi.prompt("change a", [write("a.txt", "one\n")])

  await pi.command("redo")

  assert.equal(pi.lastNotification(), "Nothing to redo")
  assert.equal(read("a.txt"), "one\n")
})

/**
 * Starts a second pi that is a subagent of `pi`: its session file is in the
 * directory that pi-subagents makes for the parent's session file.
 */
async function launchSubagent(): Promise<FakePi> {
  const sessions = path.join(path.dirname(sandbox.project), "sessions")
  const parentFile = path.join(sessions, "parent.jsonl")
  const childFile = path.join(sessions, "parent", "run", "run-0", "session.jsonl")
  const child = launch()
  mkdirSync(path.dirname(childFile), { recursive: true })
  writeFileSync(parentFile, `${JSON.stringify({ type: "session", id: pi.sessionId })}\n`)
  writeFileSync(childFile, `${JSON.stringify({ type: "session", id: child.sessionId, parentSession: parentFile })}\n`)
  pi.sessionFile = parentFile
  child.sessionFile = childFile
  child.parentSession = parentFile
  await child.start()
  return child
}
