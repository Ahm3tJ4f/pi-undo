import assert from "node:assert/strict"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { afterEach, test } from "node:test"
import { LIMITS } from "../src/config.ts"
import { isSmallTree, RootFinder } from "../src/roots.ts"
import { createSandbox, runGit, type Sandbox } from "./harness.ts"

let sandbox: Sandbox

function file(name: string): string {
  return path.join(sandbox.project, name)
}

/** Creates more files than a scan accepts, in one directory below the project. */
function createTooManyFiles(directory: string): void {
  mkdirSync(file(directory), { recursive: true })
  for (let index = 0; index <= LIMITS.maxScanFiles; index += 1) writeFileSync(file(`${directory}/f${index}`), "")
}

function commitFirstFile(): void {
  writeFileSync(file("a.txt"), "one\n")
  runGit(sandbox.project, "add", "-A")
  runGit(sandbox.project, "commit", "-qm", "init")
}

afterEach(() => {
  sandbox.remove()
})

test("the git root is found from a nested directory", async () => {
  sandbox = createSandbox({ git: true })
  mkdirSync(file("src/deep/er"), { recursive: true })

  const root = await new RootFinder([]).gitRootOf(file("src/deep/er"))

  assert.equal(root?.dir, sandbox.project)
})

test("the repository of a root names the object directory, the exclude file and the index", async () => {
  sandbox = createSandbox({ git: true })
  commitFirstFile()

  const root = await new RootFinder([]).gitRootOf(sandbox.project)

  assert.deepEqual(root?.repository, {
    objectsDir: path.join(sandbox.project, ".git", "objects"),
    excludeFile: path.join(sandbox.project, ".git", "info", "exclude"),
    indexFile: path.join(sandbox.project, ".git", "index"),
  })
})

test("the root of a linked worktree is the worktree, with the objects of the main repository", async () => {
  sandbox = createSandbox({ git: true })
  commitFirstFile()
  const worktree = path.join(path.dirname(sandbox.project), "linked")
  runGit(sandbox.project, "worktree", "add", "-q", worktree)

  const root = await new RootFinder([]).gitRootOf(realpathSync(worktree))

  assert.equal(root?.dir, realpathSync(worktree))
  assert.equal(root?.repository?.objectsDir, path.join(sandbox.project, ".git", "objects"))
  assert.equal(root?.repository?.excludeFile, path.join(sandbox.project, ".git", "info", "exclude"))
  assert.equal(root?.repository?.indexFile, path.join(sandbox.project, ".git", "worktrees", "linked", "index"))
})

test("a directory without git has no git root", async () => {
  sandbox = createSandbox()

  const root = await new RootFinder([]).gitRootOf(sandbox.project)

  assert.equal(root, undefined)
})

test("the session root of a git directory is its git root", async () => {
  sandbox = createSandbox({ git: true })
  mkdirSync(file("sub"))

  const root = await new RootFinder([]).sessionRoot(file("sub"))

  assert.equal(root?.dir, sandbox.project)
  assert.ok(root?.repository)
})

test("the session root of a small directory without git is the directory itself", async () => {
  sandbox = createSandbox()
  writeFileSync(file("a.txt"), "one\n")

  const root = await new RootFinder([]).sessionRoot(sandbox.project)

  assert.deepEqual(root, { dir: sandbox.project })
})

test("a large directory without git has no session root", async () => {
  sandbox = createSandbox()
  createTooManyFiles("many")

  const root = await new RootFinder([]).sessionRoot(sandbox.project)

  assert.equal(root, undefined)
})

test("a directory is small when its only large part is excluded", async () => {
  sandbox = createSandbox()
  createTooManyFiles("node_modules/pkg")
  writeFileSync(file("a.txt"), "one\n")

  assert.equal(await isSmallTree(sandbox.project, ["node_modules/"]), true)
  assert.equal(await isSmallTree(sandbox.project, []), false)
})

test("a nested git repository does not count for the size of a directory", async () => {
  sandbox = createSandbox()
  createTooManyFiles("vendor/lib")
  mkdirSync(file("vendor/lib/.git"))
  writeFileSync(file("a.txt"), "one\n")

  assert.equal(await isSmallTree(sandbox.project, []), true)
})

test("a directory with a few files is small", async () => {
  sandbox = createSandbox()
  mkdirSync(file("a/b"), { recursive: true })
  writeFileSync(file("a/b/c.txt"), "deep\n")

  assert.equal(await isSmallTree(sandbox.project, []), true)
})
