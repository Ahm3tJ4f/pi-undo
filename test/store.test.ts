import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { type StatePair, Store } from "../src/store.ts"
import type { FileState } from "../src/types.ts"

let root: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-undo-test-")))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function newStore(excludes: readonly string[] = []): Store {
  return new Store(path.join(root, "data"), excludes)
}

/** Saves the text in the store and returns its state. */
async function save(store: Store, content: string | Buffer, mode: "100644" | "100755" = "100644"): Promise<FileState> {
  return { blob: await store.blobs.write(Buffer.from(content)), mode }
}

function git(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer } = {}): string {
  return execFileSync("git", args, options).toString("utf8").trim()
}

describe("Store.ensure", () => {
  test("it creates a repository that git accepts", async () => {
    const store = newStore()
    await store.ensure()
    const gitDir = git(["rev-parse", "--git-dir"], { env: store.gitEnv() })
    assert.equal(path.resolve(gitDir), path.join(root, "data", "objects.git"))
    assert.equal(git(["rev-parse", "--is-bare-repository"], { env: store.gitEnv() }), "true")
  })

  test("it can be called again and the files stay the same", async () => {
    const store = newStore(["build/"])
    await store.ensure()
    const files = ["HEAD", "config", "info/attributes", "info/exclude"].map((name) =>
      path.join(root, "data", "objects.git", name),
    )
    const before = files.map((file) => statSync(file).ino)
    await store.ensure()
    await newStore(["build/"]).ensure()
    assert.deepEqual(
      files.map((file) => statSync(file).ino),
      before,
    )
  })

  test("calls at the same time create the repository once without an error", async () => {
    const store = newStore()
    await Promise.all([store.ensure(), store.ensure(), store.ensure()])
    assert.equal(git(["rev-parse", "--is-bare-repository"], { env: store.gitEnv() }), "true")
  })

  test("it writes the excludes to info/exclude", async () => {
    const store = newStore(["build/", "*.log"])
    await store.ensure()
    assert.equal(readFileSync(path.join(root, "data", "objects.git", "info", "exclude"), "utf8"), "build/\n*.log\n")
  })

  test("it updates info/exclude when the excludes change", async () => {
    await newStore(["build/"]).ensure()
    await newStore(["dist/"]).ensure()
    assert.equal(readFileSync(path.join(root, "data", "objects.git", "info", "exclude"), "utf8"), "dist/\n")
  })

  test("the attributes turn off line-ending conversion and filters", async () => {
    await newStore().ensure()
    const attributes = readFileSync(path.join(root, "data", "objects.git", "info", "attributes"), "utf8")
    assert.match(attributes, /-text/)
    assert.match(attributes, /-filter/)
  })
})

describe("Store.gitEnv", () => {
  test("it points git at the store and adds the extra variables", () => {
    const store = newStore()
    const env = store.gitEnv({ GIT_WORK_TREE: "/somewhere" })
    assert.equal(env.GIT_DIR, path.join(root, "data", "objects.git"))
    assert.equal(env.GIT_WORK_TREE, "/somewhere")
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1")
  })
})

describe("Store.has and Store.read", () => {
  test("a saved blob exists and is read back", async () => {
    const store = newStore()
    const state = await save(store, "content\n")
    assert.equal(await store.has(state?.blob as string), true)
    assert.deepEqual(await store.read(state?.blob as string), Buffer.from("content\n"))
  })

  test("an unknown blob does not exist and reads as undefined", async () => {
    const store = newStore()
    await store.ensure()
    const unknown = "0123456789abcdef0123456789abcdef01234567"
    assert.equal(await store.has(unknown), false)
    assert.equal(await store.read(unknown), undefined)
  })

  test("has refreshes the modification time of the blob", async () => {
    const store = newStore()
    const id = (await save(store, "content"))?.blob as string
    const file = path.join(root, "data", "objects.git", "objects", id.slice(0, 2), id.slice(2))
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000)
    utimesSync(file, old, old)
    await store.has(id)
    assert.ok(Date.now() - statSync(file).mtimeMs < 60_000)
  })

  test("a blob that is only in a pack file is read through git", async () => {
    const store = newStore()
    await store.ensure()
    const id = (await save(store, "packed content\n"))?.blob as string
    git(["pack-objects", "-q", path.join(root, "data", "objects.git", "objects", "pack", "pack")], {
      env: store.gitEnv(),
      input: Buffer.from(`${id}\n`),
    })
    const loose = path.join(root, "data", "objects.git", "objects", id.slice(0, 2), id.slice(2))
    rmSync(loose)
    assert.equal(existsSync(loose), false)

    assert.equal(await store.has(id), true)
    assert.deepEqual(await store.read(id), Buffer.from("packed content\n"))
  })
})

describe("Store.lineStats", () => {
  test("a modified text file counts added and removed lines", async () => {
    const store = newStore()
    const from = await save(store, "one\ntwo\nthree\n")
    const to = await save(store, "one\nTWO\nthree\nfour\nfive\n")
    assert.deepEqual(await store.lineStats([{ from, to }]), [{ added: 3, removed: 1, binary: false }])
  })

  test("an added file counts all its lines as added", async () => {
    const store = newStore()
    const to = await save(store, "a\nb\nc\n")
    assert.deepEqual(await store.lineStats([{ from: null, to }]), [{ added: 3, removed: 0, binary: false }])
  })

  test("a deleted file counts all its lines as removed", async () => {
    const store = newStore()
    const from = await save(store, "a\nb\n")
    assert.deepEqual(await store.lineStats([{ from, to: null }]), [{ added: 0, removed: 2, binary: false }])
  })

  test("a binary file is marked as binary and has no counts", async () => {
    const store = newStore()
    const from = await save(store, Buffer.from([0, 1, 2, 3, 0, 4]))
    const to = await save(store, Buffer.from([0, 9, 9, 9, 0, 4, 5]))
    assert.deepEqual(await store.lineStats([{ from, to }]), [{ added: 0, removed: 0, binary: true }])
  })

  test("an unchanged pair counts zero", async () => {
    const store = newStore()
    const state = await save(store, "same\n")
    assert.deepEqual(await store.lineStats([{ from: state, to: state }]), [{ added: 0, removed: 0, binary: false }])
  })

  test("two missing files count zero", async () => {
    const store = newStore()
    assert.deepEqual(await store.lineStats([{ from: null, to: null }]), [{ added: 0, removed: 0, binary: false }])
  })

  test("a change of the mode alone counts zero lines", async () => {
    const store = newStore()
    const from = await save(store, "a\n", "100644")
    const to = await save(store, "a\n", "100755")
    assert.deepEqual(await store.lineStats([{ from, to }]), [{ added: 0, removed: 0, binary: false }])
  })

  test("the result has the order of the pairs", async () => {
    const store = newStore()
    const pairs: StatePair[] = [
      { from: null, to: await save(store, "1\n2\n3\n4\n") },
      { from: await save(store, "x\n"), to: await save(store, "x\n") },
      { from: await save(store, "a\nb\n"), to: null },
      { from: await save(store, "p\n"), to: await save(store, "q\nr\n") },
      { from: await save(store, Buffer.from([0, 1])), to: await save(store, Buffer.from([0, 2])) },
    ]
    assert.deepEqual(await store.lineStats(pairs), [
      { added: 4, removed: 0, binary: false },
      { added: 0, removed: 0, binary: false },
      { added: 0, removed: 2, binary: false },
      { added: 2, removed: 1, binary: false },
      { added: 0, removed: 0, binary: true },
    ])
  })

  test("more than ten pairs keep their order", async () => {
    const store = newStore()
    const pairs: StatePair[] = []
    for (let index = 0; index < 25; index += 1) {
      pairs.push({ from: null, to: await save(store, "line\n".repeat(index + 1)) })
    }
    const stats = await store.lineStats(pairs)
    assert.deepEqual(
      stats?.map((stat) => stat.added),
      pairs.map((_, index) => index + 1),
    )
  })

  test("no pairs give an empty result", async () => {
    assert.deepEqual(await newStore().lineStats([]), [])
  })

  test("a blob that is not in the store gives undefined", async () => {
    const store = newStore()
    const missing: FileState = { blob: "0123456789abcdef0123456789abcdef01234567", mode: "100644" }
    assert.equal(await store.lineStats([{ from: null, to: missing }]), undefined)
  })
})

describe("Store.importBlobs", () => {
  /** A git repository with one committed-style loose blob that only that repository has. */
  function foreignRepository(content: string): { objectsDir: string; id: string } {
    const repository = path.join(root, "foreign")
    git(["init", "-q", repository])
    const id = git(["hash-object", "-w", "--stdin"], { cwd: repository, input: Buffer.from(content) })
    return { objectsDir: path.join(repository, ".git", "objects"), id }
  }

  test("a blob that only another repository has is copied into the store", async () => {
    const { objectsDir, id } = foreignRepository("foreign content\n")
    const store = newStore()
    await store.ensure()
    assert.equal(await store.blobs.read(id), undefined)

    const missing = await store.importBlobs([id], objectsDir)
    assert.deepEqual(missing, new Set())
    assert.deepEqual(await store.blobs.read(id), Buffer.from("foreign content\n"))
  })

  test("unknown blobs are returned as missing", async () => {
    const { objectsDir, id } = foreignRepository("foreign content\n")
    const store = newStore()
    await store.ensure()
    const unknown = "0123456789abcdef0123456789abcdef01234567"
    const missing = await store.importBlobs([id, unknown], objectsDir)
    assert.deepEqual(missing, new Set([unknown]))
    assert.notEqual(await store.blobs.read(id), undefined)
  })

  test("without an objects directory the absent blobs are missing", async () => {
    const store = newStore()
    await store.ensure()
    const unknown = "0123456789abcdef0123456789abcdef01234567"
    assert.deepEqual(await store.importBlobs([unknown], undefined), new Set([unknown]))
  })

  test("an empty set comes back when the store has all blobs", async () => {
    const store = newStore()
    const state = await save(store, "mine\n")
    assert.deepEqual(await store.importBlobs([state?.blob as string], undefined), new Set())
  })

  test("a blob that the store has is not looked up in the objects directory", async () => {
    const store = newStore()
    const state = await save(store, "mine\n")
    assert.deepEqual(await store.importBlobs([state?.blob as string], path.join(root, "no-such-dir")), new Set())
  })

  test("an id that is listed twice is handled once", async () => {
    const { objectsDir, id } = foreignRepository("twice\n")
    const store = newStore()
    await store.ensure()
    assert.deepEqual(await store.importBlobs([id, id], objectsDir), new Set())
  })

  test("an objects directory that does not exist leaves the blobs missing", async () => {
    const store = newStore()
    await store.ensure()
    const unknown = "0123456789abcdef0123456789abcdef01234567"
    assert.deepEqual(await store.importBlobs([unknown], path.join(root, "no-such-dir")), new Set([unknown]))
  })

  test("a binary blob is copied byte for byte", async () => {
    const repository = path.join(root, "foreign")
    git(["init", "-q", repository])
    const content = Buffer.from([0, 255, 10, 13, 0, 128])
    const id = git(["hash-object", "-w", "--stdin"], { cwd: repository, input: content })
    const store = newStore()
    await store.ensure()
    await store.importBlobs([id], path.join(repository, ".git", "objects"))
    assert.deepEqual(await store.blobs.read(id), content)
  })
})
