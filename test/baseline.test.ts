import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { afterEach, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { Baseline, FILE_TIME_TOLERANCE_MS, type ScanResult } from "../src/baseline.ts"
import { LIMITS } from "../src/config.ts"
import { type Root, RootFinder } from "../src/roots.ts"
import { Store } from "../src/store.ts"
import type { FileChange, FileState } from "../src/types.ts"
import { createSandbox, runGit, type Sandbox } from "./harness.ts"

let sandbox: Sandbox
let store: Store
let root: Root
let baseline: Baseline

/** Creates a project directory (with git or without) and a baseline for it. Excludes are the store's built-in excludes. */
async function setUp(options: { git?: boolean; skippedDirs?: string[] } = {}): Promise<void> {
  sandbox = createSandbox(options.git ? { git: true } : {})
  store = new Store(sandbox.dataDir, ["node_modules/"])
  await useProject(options.git === true, options.skippedDirs?.map((name) => file(name)) ?? [])
}

/** Points `root` and `baseline` at the project directory. Call it again after files that git needs exist. */
async function useProject(isGit: boolean, skippedDirs: string[] = []): Promise<void> {
  const found = isGit ? await new RootFinder([]).gitRootOf(sandbox.project) : undefined
  assert.ok(!isGit || found, "the project is a git repository")
  root = found ?? { dir: sandbox.project }
  baseline = new Baseline(store, root, "t1", skippedDirs)
}

function file(name: string): string {
  return path.join(sandbox.project, name)
}

function put(name: string, content: string | Buffer): void {
  mkdirSync(path.dirname(file(name)), { recursive: true })
  writeFileSync(file(name), content)
}

function commitAll(): void {
  runGit(sandbox.project, "add", "-A")
  runGit(sandbox.project, "commit", "-qm", "commit")
}

/** The change of one file in a scan result. */
function changeOf(result: ScanResult, name: string): FileChange | undefined {
  return result.changes.find((change) => change.path === file(name))
}

async function contentOf(state: FileState): Promise<string | undefined> {
  if (state === null) return undefined
  return (await store.read(state.blob))?.toString("utf8")
}

function names(result: ScanResult): string[] {
  return result.changes.map((change) => path.relative(sandbox.project, change.path)).sort()
}

afterEach(async () => {
  await baseline.close()
  sandbox.remove()
})

test("the first scan reports nothing", async () => {
  await setUp()
  put("a.txt", "one\n")

  const result = await baseline.collect()

  assert.deepEqual(result, { changes: [], unsaved: [], complete: true })
})

test("a scan reports a modified, a created and a deleted file with their content before and after", async () => {
  await setUp()
  put("changed.txt", "old\n")
  put("deleted.txt", "gone soon\n")
  await baseline.sync()

  put("changed.txt", "new\n")
  put("created.txt", "fresh\n")
  rmSync(file("deleted.txt"))
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["changed.txt", "created.txt", "deleted.txt"])
  const changed = changeOf(result, "changed.txt")
  assert.equal(await contentOf(changed?.before ?? null), "old\n")
  assert.equal(await contentOf(changed?.after ?? null), "new\n")
  assert.equal(changeOf(result, "created.txt")?.before, null)
  assert.equal(await contentOf(changeOf(result, "created.txt")?.after ?? null), "fresh\n")
  assert.equal(await contentOf(changeOf(result, "deleted.txt")?.before ?? null), "gone soon\n")
  assert.equal(changeOf(result, "deleted.txt")?.after, null)
})

test("a second scan without changes reports nothing", async () => {
  await setUp()
  put("a.txt", "one\n")
  await baseline.sync()
  put("a.txt", "two\n")
  assert.equal((await baseline.collect()).changes.length, 1)

  const result = await baseline.collect()

  assert.deepEqual(result.changes, [])
})

test("a tracked file that equals HEAD needs no saved object before it changes", async () => {
  await setUp({ git: true })
  put("a.txt", "committed\n")
  commitAll()
  const blob = runGit(sandbox.project, "rev-parse", "HEAD:a.txt").trim()
  await useProject(true)

  await baseline.sync()

  assert.equal(await store.blobs.touch(blob), false)
})

test("the old content of a tracked file stays readable after the user's repository is deleted", async () => {
  await setUp({ git: true })
  put("a.txt", "committed\n")
  commitAll()
  await useProject(true)
  await baseline.sync()
  put("a.txt", "edited\n")

  const result = await baseline.collect()
  rmSync(file(".git"), { recursive: true, force: true })

  const change = changeOf(result, "a.txt")
  assert.equal(await contentOf(change?.before ?? null), "committed\n")
  assert.equal(await contentOf(change?.after ?? null), "edited\n")
})

test("a file that was staged and not committed has its staged content as the old content", async () => {
  await setUp({ git: true })
  put("a.txt", "base\n")
  commitAll()
  put("a.txt", "staged\n")
  runGit(sandbox.project, "add", "a.txt")
  put("b.txt", "staged new file\n")
  runGit(sandbox.project, "add", "b.txt")
  await useProject(true)
  await baseline.sync()
  put("a.txt", "after the scan\n")
  put("b.txt", "also after\n")

  const result = await baseline.collect()

  assert.equal(await contentOf(changeOf(result, "a.txt")?.before ?? null), "staged\n")
  assert.equal(await contentOf(changeOf(result, "b.txt")?.before ?? null), "staged new file\n")
})

test("a repository without any commit is scanned", async () => {
  await setUp({ git: true })
  put("a.txt", "one\n")
  await useProject(true)
  await baseline.sync()

  put("a.txt", "two\n")
  put("b.txt", "new\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["a.txt", "b.txt"])
  assert.equal(await contentOf(changeOf(result, "a.txt")?.before ?? null), "one\n")
})

test("a .gitignore of the project is honoured", async () => {
  await setUp({ git: true })
  put(".gitignore", "*.log\nbuild/\n")
  put("old.log", "ignored from the start\n")
  commitAll()
  await useProject(true)
  await baseline.sync()

  put("new.log", "ignored\n")
  put("old.log", "ignored too\n")
  put("build/out.js", "ignored directory\n")
  put("src/main.ts", "visible\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["src/main.ts"])
})

test("a .gitignore is honoured in a directory without git", async () => {
  await setUp()
  put(".gitignore", "*.tmp\n")
  await baseline.sync()

  put("a.tmp", "ignored\n")
  put("a.txt", "visible\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["a.txt"])
})

test("the built-in excludes of the store are honoured", async () => {
  await setUp({ git: true })
  put("a.txt", "one\n")
  commitAll()
  await useProject(true)
  await baseline.sync()

  put("node_modules/pkg/index.js", "dependency\n")
  put("a.txt", "two\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["a.txt"])
})

test("the info/exclude file of the user's repository is honoured", async () => {
  await setUp({ git: true })
  put("a.txt", "one\n")
  commitAll()
  writeFileSync(path.join(sandbox.project, ".git", "info", "exclude"), "private.txt\n")
  await useProject(true)
  await baseline.sync()

  put("private.txt", "mine\n")
  put("public.txt", "shared\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["public.txt"])
})

test("a directory without git is scanned, and its changes are reported with the content before", async () => {
  await setUp()
  put("a.txt", "before\n")
  put("dir/b.txt", "inner\n")
  await baseline.sync()

  put("a.txt", "after\n")
  put("dir/b.txt", "inner changed\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["a.txt", "dir/b.txt"])
  assert.equal(await contentOf(changeOf(result, "dir/b.txt")?.before ?? null), "inner\n")
})

test("a change of the executable bit is reported with the modes", async () => {
  await setUp({ git: true })
  put("run.sh", "#!/bin/sh\n")
  commitAll()
  await useProject(true)
  await baseline.sync()

  chmodSync(file("run.sh"), 0o755)
  const result = await baseline.collect()

  const change = changeOf(result, "run.sh")
  assert.equal(change?.before?.mode, "100644")
  assert.equal(change?.after?.mode, "100755")
  assert.equal(change?.before?.blob, change?.after?.blob)
})

test("a new symbolic link is reported with the mode 120000 and its target as content", async () => {
  await setUp()
  put("target.txt", "target\n")
  await baseline.sync()

  symlinkSync("target.txt", file("link"))
  const result = await baseline.collect()

  const change = changeOf(result, "link")
  assert.equal(change?.before, null)
  assert.equal(change?.after?.mode, "120000")
  assert.equal(await contentOf(change?.after ?? null), "target.txt")
})

test("a file that becomes a directory with files is reported as a deleted file and new files", async () => {
  await setUp()
  put("thing", "a file\n")
  await baseline.sync()

  rmSync(file("thing"))
  put("thing/inner.txt", "inside\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["thing", "thing/inner.txt"])
  assert.equal(await contentOf(changeOf(result, "thing")?.before ?? null), "a file\n")
  assert.equal(changeOf(result, "thing")?.after, null)
  assert.equal(changeOf(result, "thing/inner.txt")?.before, null)
})

test("a directory with files that becomes a file is reported as a new file and deleted files", async () => {
  await setUp()
  put("thing/inner.txt", "inside\n")
  put("thing/other.txt", "other\n")
  await baseline.sync()

  rmSync(file("thing"), { recursive: true })
  put("thing", "now a file\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["thing", "thing/inner.txt", "thing/other.txt"])
  assert.equal(changeOf(result, "thing")?.before, null)
  assert.equal(await contentOf(changeOf(result, "thing")?.after ?? null), "now a file\n")
  assert.equal(await contentOf(changeOf(result, "thing/inner.txt")?.before ?? null), "inside\n")
  assert.equal(changeOf(result, "thing/inner.txt")?.after, null)
})

test("a nested git repository is not scanned and is listed", async () => {
  await setUp({ git: true })
  put("a.txt", "one\n")
  commitAll()
  const nested = file("vendor/lib")
  mkdirSync(nested, { recursive: true })
  runGit(nested, "init", "-q")
  writeFileSync(path.join(nested, "inner.txt"), "inner\n")
  await useProject(true)
  await baseline.sync()

  writeFileSync(path.join(nested, "inner.txt"), "inner changed\n")
  writeFileSync(path.join(nested, "more.txt"), "more\n")
  put("a.txt", "two\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["a.txt"])
  assert.deepEqual(baseline.nestedRepositories.map(withoutTrailingSlash), [nested])
})

test("a nested git repository is listed as a directory path without a trailing slash", async () => {
  await setUp({ git: true })
  put("a.txt", "one\n")
  commitAll()
  const nested = file("vendor/lib")
  mkdirSync(nested, { recursive: true })
  runGit(nested, "init", "-q")
  writeFileSync(path.join(nested, "inner.txt"), "inner\n")
  await useProject(true)

  await baseline.sync()

  assert.deepEqual(baseline.nestedRepositories, [nested])
})

test("a new file that is too large is not saved and appears in the unsaved files", async () => {
  await setUp()
  put("small.txt", "small\n")
  await baseline.sync()

  put("huge.bin", Buffer.alloc(LIMITS.maxNewFileBytes + 1))
  const appeared = await baseline.collect()
  put("huge.bin", Buffer.alloc(LIMITS.maxNewFileBytes + 2))
  const changed = await baseline.collect()
  const unchanged = await baseline.collect()

  assert.deepEqual(appeared.changes, [])
  assert.deepEqual(appeared.unsaved, [file("huge.bin")])
  assert.deepEqual(changed.changes, [])
  assert.deepEqual(changed.unsaved, [file("huge.bin")])
  assert.deepEqual(unchanged.unsaved, [])
})

test("more new files than the limit turn the baseline off", async () => {
  await setUp()
  put("a.txt", "one\n")
  await baseline.sync()

  mkdirSync(file("many"))
  for (let index = 0; index <= LIMITS.maxScanFiles; index += 1) writeFileSync(file(`many/f${index}`), "x")
  const result = await baseline.collect()
  put("a.txt", "two\n")
  const later = await baseline.collect()

  assert.deepEqual(result.changes, [])
  assert.match(baseline.disabledReason ?? "", /it has 10001 new files \(the limit is 10000\)/)
  assert.deepEqual(later.changes, [])
})

test("a file of the user's repository in a skipped directory is not reported", async () => {
  await setUp({ git: true, skippedDirs: ["skipme"] })
  put("skipme/tracked.txt", "one\n")
  put("a.txt", "one\n")
  commitAll()
  await baseline.sync()

  put("skipme/tracked.txt", "two\n")
  put("a.txt", "two\n")

  assert.deepEqual(names(await baseline.collect()), ["a.txt"])
})

test("a skipped directory inside the tree is not scanned", async () => {
  await setUp({ skippedDirs: ["skipme"] })
  put("a.txt", "one\n")
  await baseline.sync()

  put("skipme/inner.txt", "hidden\n")
  put("b.txt", "visible\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["b.txt"])
})

test("two baselines with different ids both see the same change", async () => {
  await setUp()
  put("a.txt", "one\n")
  const second = new Baseline(store, root, "t2", [])
  try {
    await baseline.sync()
    await second.sync()

    put("a.txt", "two\n")
    const first = await baseline.collect()
    const other = await second.collect()

    assert.deepEqual(names(first), ["a.txt"])
    assert.deepEqual(names(other), ["a.txt"])
  } finally {
    await second.close()
  }
})

test("a new baseline starts from the shared index after another one closed", async () => {
  await setUp()
  put("a.txt", "one\n")
  await baseline.sync()
  put("a.txt", "two\n")
  await baseline.collect()
  await baseline.close()

  const next = new Baseline(store, root, "t3", [])
  try {
    const first = await next.collect()
    put("b.txt", "new\n")
    const second = await next.collect()

    assert.deepEqual(first.changes, [])
    assert.deepEqual(names(second), ["b.txt"])
  } finally {
    await next.close()
  }
})

test("scans never modify the user's repository", async () => {
  await setUp({ git: true })
  put("a.txt", "one\n")
  put("b.txt", "two\n")
  commitAll()
  put("a.txt", "modified in the working tree\n")
  runGit(sandbox.project, "add", "a.txt")
  put("c.txt", "untracked\n")
  await useProject(true)
  const status = () => runGit(sandbox.project, "--no-optional-locks", "status", "--porcelain=v2")
  const indexFile = path.join(sandbox.project, ".git", "index")
  const indexBytes = readFileSync(indexFile)
  const indexTimeBefore = statSync(indexFile).mtimeMs

  await baseline.sync()
  put("b.txt", "changed by the agent\n")
  put("d.txt", "created by the agent\n")
  const statusBefore = status()
  const result = await baseline.collect()
  rmSync(file("c.txt"))
  await baseline.collect()
  rmSync(file("c.txt"), { force: true })

  assert.deepEqual(names(result), ["b.txt", "d.txt"])
  assert.equal(status().replace(/^\? c\.txt\n/m, ""), statusBefore.replace(/^\? c\.txt\n/m, ""))
  assert.equal(statSync(indexFile).mtimeMs, indexTimeBefore)
  assert.deepEqual(readFileSync(indexFile), indexBytes)
})

test("a damaged private index gives an incomplete scan and the next scan works again", async () => {
  await setUp({ git: true })
  put("a.txt", "one\n")
  commitAll()
  await useProject(true)
  await baseline.sync()
  const indexFile = privateIndexFiles()[0] as string
  writeFileSync(indexFile, "this is not an index")

  const damaged = await baseline.collect()
  put("b.txt", "new\n")
  const recovered = await baseline.collect()

  assert.equal(damaged.complete, false)
  assert.deepEqual(damaged.changes, [])
  assert.equal(recovered.complete, true)
  assert.deepEqual(names(recovered), ["b.txt"])
})

test("a repository with a damaged index at the first scan is scanned from its HEAD commit", async () => {
  await setUp({ git: true })
  put("a.txt", "committed\n")
  commitAll()
  await useProject(true)
  const userIndex = path.join(sandbox.project, ".git", "index")
  const goodIndex = readFileSync(userIndex)
  writeFileSync(userIndex, "this is not an index")

  await baseline.sync()
  writeFileSync(userIndex, goodIndex)
  put("a.txt", "edited\n")
  const result = await baseline.collect()

  assert.equal(baseline.disabledReason, undefined)
  assert.deepEqual(names(result), ["a.txt"])
  assert.equal(await contentOf(changeOf(result, "a.txt")?.before ?? null), "committed\n")
})

test("a file that is moved is one deleted and one created file", async () => {
  await setUp()
  put("old.txt", "same\n")
  await baseline.sync()

  renameSync(file("old.txt"), file("new.txt"))
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["new.txt", "old.txt"])
  assert.equal(existsSync(file("old.txt")), false)
})

function withoutTrailingSlash(directory: string): string {
  return directory.replace(/\/$/, "")
}

/** The private index files of the baseline "t1" in the data directory. */
function privateIndexFiles(): string[] {
  const rootsDir = path.join(store.dir, "roots")
  return readdirSync(rootsDir).flatMap((directory) =>
    readdirSync(path.join(rootsDir, directory))
      .filter((name) => /^index\.\d+\.t1$/.test(name))
      .map((name) => path.join(rootsDir, directory, name)),
  )
}

// --- Files that git stores in another form than they have on disk ---

/** Gives the files an old time, so that git trusts its index entries without reading the files. */
function makeOld(...fileNames: string[]): void {
  const longAgo = new Date(Date.now() - 3_600_000)
  for (const name of fileNames) utimesSync(file(name), longAgo, longAgo)
}

/** Creates a git project where `*.dat` files go through a filter: git stores them in upper case. */
async function setUpWithFilter(): Promise<void> {
  await setUp({ git: true })
  runGit(sandbox.project, "config", "filter.upper.clean", "tr a-z A-Z")
  runGit(sandbox.project, "config", "filter.upper.smudge", "tr A-Z a-z")
  put(".gitattributes", "*.dat filter=upper\n*.txt text eol=crlf\n")
}

/** The number of file contents that the store holds. Trees that git writes for a scan do not count. */
function savedContentCount(): number {
  const gitDir = path.join(sandbox.dataDir, "objects.git")
  if (!existsSync(gitDir)) return 0
  const objects = runGit(sandbox.project, `--git-dir=${gitDir}`, "cat-file", "--batch-all-objects", "--batch-check")
  return objects.split("\n").filter((line) => line.split(" ")[1] === "blob").length
}

test("a file that a git filter converts is reported with the bytes of the disk, not with what git stores", async () => {
  await setUpWithFilter()
  put("data.dat", "hello\n")
  makeOld("data.dat")
  commitAll()
  assert.equal(runGit(sandbox.project, "cat-file", "blob", ":data.dat"), "HELLO\n")
  await useProject(true)
  await baseline.sync()

  put("data.dat", "changed\n")
  const result = await baseline.collect()

  assert.equal(await contentOf(changeOf(result, "data.dat")?.before ?? null), "hello\n")
  assert.equal(await contentOf(changeOf(result, "data.dat")?.after ?? null), "changed\n")
})

test("a file with converted line endings is reported with the line endings of the disk", async () => {
  await setUpWithFilter()
  put("windows.txt", "one\r\ntwo\r\n")
  makeOld("windows.txt")
  commitAll()
  await useProject(true)
  await baseline.sync()

  put("windows.txt", "one\r\nthree\r\n")
  const result = await baseline.collect()

  assert.equal(await contentOf(changeOf(result, "windows.txt")?.before ?? null), "one\r\ntwo\r\n")
})

test("a large converted file is not copied into the store, and its change is reported as unsaved", async () => {
  await setUpWithFilter()
  put("large.dat", "a".repeat(LIMITS.maxNewFileBytes + 1))
  put("plain.md", "plain\n")
  makeOld("large.dat", "plain.md")
  commitAll()
  await useProject(true)
  await baseline.sync()
  assert.equal(savedContentCount(), 0, "the first scan saves no file content")

  put("large.dat", "b".repeat(LIMITS.maxNewFileBytes + 1))
  put("plain.md", "plain and more\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["plain.md"])
  assert.deepEqual(result.unsaved, [file("large.dat")])
})

test("the next change of a large converted file is reported with its content", async () => {
  await setUpWithFilter()
  put("large.dat", "a".repeat(LIMITS.maxNewFileBytes + 1))
  makeOld("large.dat")
  commitAll()
  await useProject(true)
  await baseline.sync()
  put("large.dat", "second\n")
  await baseline.collect()

  put("large.dat", "third\n")
  const result = await baseline.collect()

  assert.equal(await contentOf(changeOf(result, "large.dat")?.before ?? null), "second\n")
  assert.equal(await contentOf(changeOf(result, "large.dat")?.after ?? null), "third\n")
})

test("a converted file that did not change is not reported", async () => {
  await setUpWithFilter()
  put("data.dat", "hello\n")
  put("windows.txt", "one\r\ntwo\r\n")
  put("other.md", "other\n")
  makeOld("data.dat", "windows.txt", "other.md")
  commitAll()
  await useProject(true)
  await baseline.sync()

  put("other.md", "other, changed\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["other.md"])
  assert.deepEqual(result.unsaved, [])
})

test("with core.autocrlf, every file is reported with the bytes of the disk", async () => {
  await setUp({ git: true })
  runGit(sandbox.project, "config", "core.autocrlf", "true")
  put("windows.txt", "one\r\ntwo\r\n")
  makeOld("windows.txt")
  commitAll()
  await useProject(true)
  await baseline.sync()

  put("windows.txt", "one\r\n")
  const result = await baseline.collect()

  assert.equal(await contentOf(changeOf(result, "windows.txt")?.before ?? null), "one\r\ntwo\r\n")
})

test("a change of a file that the user hides from git with assume-unchanged is reported", async () => {
  await setUp({ git: true })
  put("local.cfg", "mine\n")
  makeOld("local.cfg")
  commitAll()
  runGit(sandbox.project, "update-index", "--assume-unchanged", "local.cfg")
  await useProject(true)
  await baseline.sync()

  put("local.cfg", "changed\n")
  const result = await baseline.collect()

  assert.equal(await contentOf(changeOf(result, "local.cfg")?.before ?? null), "mine\n")
  assert.equal(runGit(sandbox.project, "ls-files", "-v", "local.cfg").trim(), "h local.cfg", "the user's flag stays")
})

test("a file that grew over the size limit and shrank again is reported as unsaved, not with stale content", async () => {
  await setUp({ git: true })
  put("data.bin", "small\n")
  commitAll()
  await useProject(true)
  await baseline.sync()
  put("data.bin", "x".repeat(LIMITS.maxFileBytes + 1))
  const grown = await baseline.collect()
  assert.deepEqual(grown.unsaved, [file("data.bin")])

  put("data.bin", "small again\n")
  const shrunk = await baseline.collect()

  assert.deepEqual(names(shrunk), [])
  assert.deepEqual(shrunk.unsaved, [file("data.bin")])
})

test("a scan after the private index is gone says that it is not complete", async () => {
  await setUp()
  put("a.txt", "one\n")
  await baseline.sync()
  for (const directory of readdirSync(path.join(sandbox.dataDir, "roots"))) {
    for (const name of readdirSync(path.join(sandbox.dataDir, "roots", directory))) {
      if (name.startsWith("index")) rmSync(path.join(sandbox.dataDir, "roots", directory, name))
    }
  }

  put("a.txt", "two\n")
  const result = await baseline.collect()

  assert.deepEqual(result, { changes: [], unsaved: [], complete: false })
})

// --- Files that come into view without a change ---

/** Waits until files that exist now are older than the last scan by more than the tolerance for file times. */
async function waitUntilFilesAreOld(): Promise<void> {
  await sleep(FILE_TIME_TOLERANCE_MS + 300)
}

test("files that come into view without a change are not new, but files that the agent makes are", async () => {
  await setUp({ git: true })
  put("config/.gitignore", "secret.env\n*.log\n")
  put("src/lib/a.js", "a\n")
  commitAll()
  put("config/secret.env", "KEY=1\n")
  put("config/old.log", "old\n")
  put("vendor/lib/x.txt", "x\n")
  runGit(file("vendor/lib"), "init", "-q")
  await useProject(true)
  await waitUntilFilesAreOld()
  await baseline.sync()

  put("config/.gitignore", "")
  put("config/old.log", "changed\n")
  put("config/new.log", "new\n")
  rmSync(file("vendor/lib/.git"), { recursive: true })
  renameSync(file("src/lib"), file("src/core"))
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["config/.gitignore", "config/new.log", "src/core/a.js", "src/lib/a.js"])
  assert.equal(changeOf(result, "config/new.log")?.before, null)
  assert.equal(changeOf(result, "src/core/a.js")?.before, null)
  assert.deepEqual(result.unsaved, [file("config/old.log")])
})

test("a file that a changed exclude file of the repository brings into view is not new", async () => {
  await setUp({ git: true })
  put("a.txt", "a\n")
  commitAll()
  writeFileSync(file(".git/info/exclude"), "private.txt\n")
  put("private.txt", "mine\n")
  await useProject(true)
  await waitUntilFilesAreOld()
  await baseline.sync()

  writeFileSync(file(".git/info/exclude"), "")
  put("made.txt", "new\n")
  const result = await baseline.collect()

  assert.deepEqual(names(result), ["made.txt"])
  assert.deepEqual(result.unsaved, [])
})

// --- Scans that fail ---

/**
 * Puts a fake git first in PATH. Its `update-index` stops with SIGBUS while the file `crashMarker` exists,
 * and it leaves the lock of the index behind, as git does when a file gets shorter while git reads it.
 * The fake must be in place before the baseline is made, because the baseline keeps its environment.
 */
function useCrashingGit(options: { once: boolean }): { crashMarker: string; restore: () => void } {
  const directory = path.join(sandbox.dataDir, "..", "fake-git")
  const crashMarker = path.join(directory, "crash")
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
  mkdirSync(directory, { recursive: true })
  const script = [
    "#!/bin/sh",
    `if [ "$1" = "update-index" ] && [ -e ${JSON.stringify(crashMarker)} ]; then`,
    options.once ? `  rm -f ${JSON.stringify(crashMarker)}` : "  :",
    '  : > "$GIT_INDEX_FILE.lock"',
    "  kill -BUS $$",
    "fi",
    `exec ${JSON.stringify(realGit)} "$@"`,
  ]
  writeFileSync(path.join(directory, "git"), `${script.join("\n")}\n`, { mode: 0o755 })
  const previousPath = process.env.PATH
  process.env.PATH = `${directory}${path.delimiter}${previousPath ?? ""}`
  return {
    crashMarker,
    restore: () => {
      process.env.PATH = previousPath
    },
  }
}

test("a scan in which git crashes one time is tried again and reports the changes", async () => {
  await setUp()
  const fakeGit = useCrashingGit({ once: true })
  try {
    put("a.txt", "one\n")
    await useProject(false)
    await baseline.sync()

    writeFileSync(fakeGit.crashMarker, "")
    put("a.txt", "two\n")
    const result = await baseline.collect()

    assert.equal(existsSync(fakeGit.crashMarker), false, "git crashed one time")
    assert.deepEqual(names(result), ["a.txt"])
    assert.equal(result.complete, true)
    assert.equal(baseline.disabledReason, undefined)
  } finally {
    fakeGit.restore()
  }
})

test("a tree is not scanned any more only after three scans in a row failed", async () => {
  await setUp()
  const fakeGit = useCrashingGit({ once: false })
  try {
    put("a.txt", "one\n")
    await useProject(false)
    await baseline.sync()

    writeFileSync(fakeGit.crashMarker, "")
    put("a.txt", "two\n")
    const first = await baseline.collect()
    const second = await baseline.collect()
    assert.equal(first.complete, false)
    assert.equal(second.complete, false)
    assert.equal(baseline.disabledReason, undefined)

    await baseline.collect()
    assert.match(baseline.disabledReason ?? "", /^git cannot scan it \(git update-index failed .*stopped by SIGBUS\)$/)
  } finally {
    fakeGit.restore()
  }
})

test("a scan works again after failed scans when git works again", async () => {
  await setUp()
  const fakeGit = useCrashingGit({ once: false })
  try {
    put("a.txt", "one\n")
    await useProject(false)
    await baseline.sync()

    writeFileSync(fakeGit.crashMarker, "")
    put("a.txt", "two\n")
    await baseline.collect()
    await baseline.collect()
    rmSync(fakeGit.crashMarker)
    await baseline.collect()
    put("a.txt", "three\n")
    const result = await baseline.collect()

    assert.deepEqual(names(result), ["a.txt"])
    assert.equal(await contentOf(changeOf(result, "a.txt")?.before ?? null), "two\n")
    assert.equal(baseline.disabledReason, undefined)
  } finally {
    fakeGit.restore()
  }
})
