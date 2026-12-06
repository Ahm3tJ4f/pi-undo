import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { afterEach, test } from "node:test"
import { timestamp } from "../src/changes.ts"
import { LIMITS } from "../src/config.ts"
import { RootFinder } from "../src/roots.ts"
import { Store } from "../src/store.ts"
import { ScannedTrees } from "../src/trees.ts"
import type { ChangeReport } from "../src/types.ts"
import { createSandbox, runGit, type Sandbox } from "./harness.ts"

let sandbox: Sandbox
let trees: ScannedTrees

/** Creates the sandbox and the trees object. It does not open a tree yet. */
function setUp(options: { git?: boolean } = {}): void {
  sandbox = createSandbox(options)
  trees = new ScannedTrees(new Store(sandbox.dataDir, ["node_modules/"]), new RootFinder([]), "t1", [sandbox.dataDir])
}

function file(name: string): string {
  return path.join(sandbox.project, name)
}

function put(name: string, content: string): void {
  mkdirSync(path.dirname(file(name)), { recursive: true })
  writeFileSync(file(name), content)
}

/** Creates a git repository with one committed file, next to the project directory. */
function createRepository(name: string): string {
  const directory = path.join(path.dirname(sandbox.project), name)
  mkdirSync(directory)
  runGit(directory, "init", "-q")
  runGit(directory, "config", "user.email", "test@example.com")
  runGit(directory, "config", "user.name", "Test")
  runGit(directory, "config", "commit.gpgsign", "false")
  writeFileSync(path.join(directory, "file.txt"), "one\n")
  runGit(directory, "add", "-A")
  runGit(directory, "commit", "-qm", "init")
  return directory
}

function changedNames(report: ChangeReport): string[] {
  return report.changes.map((change) => change.path).sort()
}

function withoutTrailingSlash(directory: string): string {
  return directory.replace(/\/$/, "")
}

afterEach(async () => {
  await trees.close()
  sandbox.remove()
})

test("changes that happen after a sync are collected with times in the right order", async () => {
  setUp({ git: true })
  put("a.txt", "one\n")
  trees.open(sandbox.project)
  await trees.sync()
  const syncedAt = timestamp()

  put("a.txt", "two\n")
  const report = await trees.collect(true)

  assert.deepEqual(changedNames(report), [file("a.txt")])
  const change = report.changes[0]
  assert.ok(change && change.capturedAt <= change.observedAt)
  assert.ok(change.capturedAt <= syncedAt)
})

test("the first scan of a tree reports nothing", async () => {
  setUp()
  put("a.txt", "one\n")
  trees.open(sandbox.project)
  await trees.sync()

  const report = await trees.collect(true)

  assert.deepEqual(report, { changes: [] })
})

test("a large directory without git gives a note and no changes", async () => {
  setUp()
  mkdirSync(file("many"))
  for (let index = 0; index <= LIMITS.maxScanFiles; index += 1) writeFileSync(file(`many/f${index}`), "")
  trees.open(sandbox.project)
  await trees.sync()

  put("new.txt", "created by a command\n")
  const report = await trees.collect(true)

  assert.deepEqual(report.changes, [])
  assert.equal(report.notes?.length, 1)
  assert.match(report.notes?.[0] ?? "", /^Shell commands ran in /)
  assert.deepEqual(trees.directories, [])
})

test("a tree that was added with include shows its changes", async () => {
  setUp({ git: true })
  const other = createRepository("other")
  trees.open(sandbox.project)
  await trees.sync()

  await trees.include(path.join(other, "sub"))
  writeFileSync(path.join(other, "file.txt"), "two\n")
  writeFileSync(path.join(other, "new.txt"), "new\n")
  const report = await trees.collect(true)

  assert.deepEqual(changedNames(report), [path.join(other, "file.txt"), path.join(other, "new.txt")])
})

test("include ignores a directory that is not in a git repository", async () => {
  setUp({ git: true })
  trees.open(sandbox.project)
  await trees.sync()

  await trees.include(path.join(sandbox.project, "..", ".."))

  assert.deepEqual(trees.directories, [sandbox.project])
})

test("a nested repository that a scan finds becomes a tree at the next sync", async () => {
  setUp({ git: true })
  put("a.txt", "one\n")
  runGit(sandbox.project, "add", "-A")
  runGit(sandbox.project, "commit", "-qm", "init")
  const nested = file("vendor/lib")
  mkdirSync(nested, { recursive: true })
  runGit(nested, "init", "-q")
  writeFileSync(path.join(nested, "inner.txt"), "one\n")
  trees.open(sandbox.project)
  await trees.sync()

  writeFileSync(path.join(nested, "inner.txt"), "two\n")
  const report = await trees.collect(true)

  assert.deepEqual(trees.directories.map(withoutTrailingSlash).sort(), [sandbox.project, nested])
  assert.deepEqual(changedNames(report), [path.join(nested, "inner.txt")])
})

test("a nested repository that a command names is not added a second time", async () => {
  setUp({ git: true })
  put("a.txt", "one\n")
  runGit(sandbox.project, "add", "-A")
  runGit(sandbox.project, "commit", "-qm", "init")
  const nested = file("vendor/lib")
  mkdirSync(nested, { recursive: true })
  runGit(nested, "init", "-q")
  writeFileSync(path.join(nested, "inner.txt"), "one\n")
  trees.open(sandbox.project)
  await trees.sync()

  await trees.include(nested)

  assert.equal(trees.directories.length, 2)
})

test("the number of trees stays within the limit and the session tree stays", async () => {
  setUp({ git: true })
  trees.open(sandbox.project)
  await trees.sync()

  for (let index = 0; index < LIMITS.maxRoots + 3; index += 1) await trees.include(createRepository(`repo${index}`))
  const report = await trees.collect(true)

  assert.equal(trees.directories.length, LIMITS.maxRoots)
  assert.ok(trees.directories.includes(sandbox.project))
  assert.deepEqual(report.changes, [])
})

test("the directories are the scanned trees", async () => {
  setUp({ git: true })
  assert.deepEqual(trees.directories, [])
  const other = createRepository("other")

  trees.open(sandbox.project)
  await trees.sync()
  await trees.include(other)

  assert.deepEqual(trees.directories, [sandbox.project, other])
})

test("take returns what the scans found one time only", async () => {
  setUp()
  put("a.txt", "one\n")
  trees.open(sandbox.project)
  await trees.sync()
  assert.deepEqual(trees.take(), { changes: [] })
  put("a.txt", "two\n")
  assert.equal((await trees.collect(true)).changes.length, 1)

  assert.deepEqual(trees.take(), { changes: [] })
  assert.deepEqual(trees.take(), { changes: [] })
})
