import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, readdir, rename, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { cleanup, cleanupIfDue } from "../src/cleanup.ts"
import { git, userGitEnv } from "../src/git.ts"
import { Store } from "../src/store.ts"

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const RETENTION_DAYS = 30
const DEAD_PID = 2_147_483_646
const ROOT_ID = "0123456789abcdef"

let dir: string
let store: Store

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "pi-undo-"))
  store = new Store(dir, [])
  await store.ensure()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  )
}

/** Sets the modification time of the file to `days` days before now. */
async function age(file: string, days: number): Promise<void> {
  const time = new Date(Date.now() - days * DAY_MS)
  await utimes(file, time, time)
}

function blobFile(id: string): string {
  return path.join(dir, "objects.git", "objects", id.slice(0, 2), id.slice(2))
}

async function writeOldBlob(content: string, days = RETENTION_DAYS + 5): Promise<string> {
  const id = await store.blobs.write(Buffer.from(content))
  await age(blobFile(id), days)
  return id
}

/** Writes a file in the directory and returns its path. */
async function writeInDir(relative: string, content = "x"): Promise<string> {
  const file = path.join(dir, relative)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
  return file
}

/** Makes a tree directory whose shared index refers to the blobs. `treePath` is the content of its `root` file. */
async function makeRootWithIndex(blobs: Record<string, string>, treePath: string, rootId = ROOT_ID): Promise<string> {
  const rootDir = path.join(dir, "roots", rootId)
  await mkdir(rootDir, { recursive: true })
  await writeFile(path.join(rootDir, "root"), `${treePath}\n`)
  const env = store.gitEnv({ GIT_INDEX_FILE: path.join(rootDir, "index") })
  for (const [name, id] of Object.entries(blobs)) {
    await git(["update-index", "--add", "--cacheinfo", `100644,${id},${name}`], { cwd: rootDir, env })
  }
  return rootDir
}

describe("cleanup of objects", () => {
  it("removes an old blob that no tree refers to", async () => {
    const id = await writeOldBlob("old")
    const report = await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(blobFile(id)), false)
    assert.equal(report.removedObjects, 1)
  })

  it("keeps a fresh blob", async () => {
    const id = await store.blobs.write(Buffer.from("fresh"))
    const report = await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(blobFile(id)), true)
    assert.equal(report.removedObjects, 0)
  })

  it("keeps an old blob that the shared index of a tree refers to", async () => {
    const protectedId = await writeOldBlob("protected")
    const otherId = await writeOldBlob("other")
    await makeRootWithIndex({ "file.txt": protectedId, "deep/dir/file.txt": protectedId }, "/does/not/exist")
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(blobFile(protectedId)), true)
    assert.equal(await exists(blobFile(otherId)), false)
  })

  it("keeps an old blob that only the private index of a running session refers to", async () => {
    const protectedId = await writeOldBlob("protected")
    const rootDir = await makeRootWithIndex({ "file.txt": protectedId }, "/does/not/exist")
    await rename(path.join(rootDir, "index"), path.join(rootDir, `index.${process.pid}.abc`))
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(blobFile(protectedId)), true)
  })

  it("removes no object when git cannot read an index: the protected objects are not known then", async () => {
    const id = await writeOldBlob("old")
    const rootDir = await makeRootWithIndex({}, "/does/not/exist")
    await writeFile(path.join(rootDir, "index"), "this is not an index")
    const report = await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(blobFile(id)), true)
    assert.equal(report.removedObjects, 0)
  })

  it("keeps an old blob of a tree that is a git working tree", async () => {
    const workTree = path.join(dir, "work")
    await mkdir(workTree)
    await git(["init", "--quiet"], { cwd: workTree, env: userGitEnv() })
    const protectedId = await writeOldBlob("in a repository")
    await makeRootWithIndex({ "file.txt": protectedId }, workTree)
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(blobFile(protectedId)), true)
  })

  it("removes an old temporary object file and keeps a fresh one", async () => {
    const id = await writeOldBlob("neighbour", 0)
    const objectDir = path.dirname(blobFile(id))
    const oldTemporary = path.join(objectDir, "tmp_obj_old")
    const freshTemporary = path.join(objectDir, "tmp_obj_fresh")
    await writeFile(oldTemporary, "x")
    await writeFile(freshTemporary, "x")
    await age(oldTemporary, 2)
    const report = await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(oldTemporary), false)
    assert.equal(await exists(freshTemporary), true)
    assert.equal(report.removedObjects, 1)
  })

  it("does not touch the pack and info directories", async () => {
    const packFile = await writeInDir("objects.git/objects/pack/pack-1.pack")
    const infoFile = await writeInDir("objects.git/objects/info/packs")
    await age(packFile, 100)
    await age(infoFile, 100)
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(packFile), true)
    assert.equal(await exists(infoFile), true)
  })
})

describe("cleanup of private indexes", () => {
  it("removes the private index of a process that ended, with its leftovers", async () => {
    const rootDir = await makeRootWithIndex({}, "/x")
    await writeFile(path.join(rootDir, "index"), "shared")
    const names = [`index.${DEAD_PID}.abc`, `index.${DEAD_PID}.abc.lock`, `index.${DEAD_PID}.abc.shared`]
    for (const name of names) await writeFile(path.join(rootDir, name), "x")
    const report = await cleanup(store, { retentionDays: RETENTION_DAYS })
    for (const name of names) assert.equal(await exists(path.join(rootDir, name)), false)
    assert.equal(await exists(path.join(rootDir, "index")), true)
    assert.equal(report.removedIndexes, 3)
  })

  it("keeps the private index of a process that runs", async () => {
    const rootDir = await makeRootWithIndex({}, "/x")
    const privateIndex = path.join(rootDir, `index.${process.pid}.abc`)
    await writeFile(privateIndex, "x")
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(privateIndex), true)
  })

  it("keeps the private index of a process that runs when the session did not scan for a week", async () => {
    const rootDir = await makeRootWithIndex({}, "/x")
    const privateIndex = path.join(rootDir, `index.${process.pid}.abc`)
    await writeFile(privateIndex, "x")
    await age(privateIndex, 8)
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(privateIndex), true)
  })

  it("removes the private index of a process that runs when the file is older than the retention time", async () => {
    const rootDir = await makeRootWithIndex({}, "/x")
    const privateIndex = path.join(rootDir, `index.${process.pid}.abc`)
    await writeFile(privateIndex, "x")
    await age(privateIndex, RETENTION_DAYS + 1)
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(privateIndex), false)
  })
})

describe("cleanup of trees", () => {
  async function makeRootWithIndexAge(rootId: string, days: number): Promise<string> {
    const rootDir = path.join(dir, "roots", rootId)
    await mkdir(rootDir, { recursive: true })
    await writeFile(path.join(rootDir, "root"), "/x\n")
    await writeFile(path.join(rootDir, "index"), "not a real index")
    await age(path.join(rootDir, "index"), days)
    return rootDir
  }

  it("removes a tree directory whose index is old", async () => {
    const rootDir = await makeRootWithIndexAge(ROOT_ID, RETENTION_DAYS + 1)
    const report = await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(rootDir), false)
    assert.equal(report.removedRoots, 1)
  })

  it("keeps a tree directory whose index is fresh", async () => {
    const rootDir = await makeRootWithIndexAge(ROOT_ID, 1)
    const report = await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(rootDir), true)
    assert.equal(report.removedRoots, 0)
  })

  it("removes an old tree directory that has no index", async () => {
    const rootDir = path.join(dir, "roots", ROOT_ID)
    await mkdir(rootDir, { recursive: true })
    await writeFile(path.join(rootDir, "root"), "/x\n")
    await age(rootDir, RETENTION_DAYS + 1)
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(rootDir), false)
  })

  it("keeps a new tree directory that has no index yet: a session is about to scan the tree", async () => {
    const rootDir = path.join(dir, "roots", ROOT_ID)
    await mkdir(rootDir, { recursive: true })
    await writeFile(path.join(rootDir, "root"), "/x\n")
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(rootDir), true)
  })

  it("keeps an old tree directory that has the private index of a process that runs", async () => {
    const rootDir = await makeRootWithIndexAge(ROOT_ID, RETENTION_DAYS + 1)
    await writeFile(path.join(rootDir, `index.${process.pid}.abc`), "x")
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(rootDir), true)
  })

  it("leaves no copy of the index in a tree directory", async () => {
    const id = await writeOldBlob("content", 0)
    const rootDir = await makeRootWithIndex({ "file.txt": id }, "/x")
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.deepEqual((await readdir(rootDir)).sort(), ["index", "root"])
  })
})

describe("cleanup of inboxes", () => {
  it("removes an old inbox file and keeps a fresh one", async () => {
    const oldInbox = await writeInDir("inbox/old.jsonl")
    const freshInbox = await writeInDir("inbox/fresh.jsonl")
    await age(oldInbox, RETENTION_DAYS + 1)
    const report = await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(oldInbox), false)
    assert.equal(await exists(freshInbox), true)
    assert.equal(report.removedInboxes, 1)
  })
})

describe("cleanup of old-version stores", () => {
  async function makeLegacyStore(id: string, days: number): Promise<string> {
    const legacyDir = path.dirname(await writeInDir(`snapshots/${id}/HEAD`, "ref: refs/heads/main\n"))
    const meta = await writeInDir(`snapshots/${id}/meta.json`, "{}")
    await mkdir(path.join(legacyDir, "objects"))
    for (const file of [path.join(legacyDir, "HEAD"), meta, path.join(legacyDir, "objects"), legacyDir]) {
      await age(file, days)
    }
    return legacyDir
  }

  it("removes an old store, and keeps a fresh one", async () => {
    const oldStore = await makeLegacyStore("a".repeat(24), RETENTION_DAYS + 1)
    const freshStore = await makeLegacyStore("b".repeat(24), 1)
    const report = await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(oldStore), false)
    assert.equal(await exists(freshStore), true)
    assert.equal(report.removedLegacyStores, 1)
  })

  it("keeps a store when one of its entries was used lately", async () => {
    const legacyDir = await makeLegacyStore("c".repeat(24), RETENTION_DAYS + 1)
    const time = new Date()
    await utimes(path.join(legacyDir, "meta.json"), time, time)
    await age(legacyDir, RETENTION_DAYS + 1)
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(legacyDir), true)
  })

  it("removes the snapshots directory when no store is left", async () => {
    await makeLegacyStore("d".repeat(24), RETENTION_DAYS + 1)
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(path.join(dir, "snapshots")), false)
  })
})

describe("cleanup of the error log", () => {
  it("removes a large error log", async () => {
    const log = await writeInDir("errors.log", "x".repeat(1024 * 1024 + 1))
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(log), false)
  })

  it("keeps a small error log", async () => {
    const log = await writeInDir("errors.log", "x".repeat(1024))
    await cleanup(store, { retentionDays: RETENTION_DAYS })
    assert.equal(await exists(log), true)
  })
})

describe("cleanup when the data directory does not exist", () => {
  it("returns zero counts and does not throw", async () => {
    const missing = new Store(path.join(dir, "missing"), [])
    const report = await cleanup(missing, { retentionDays: RETENTION_DAYS })
    assert.deepEqual(report, {
      removedObjects: 0,
      removedRoots: 0,
      removedIndexes: 0,
      removedInboxes: 0,
      removedLegacyStores: 0,
    })
  })

  it("does not throw and does not create the data directory in cleanupIfDue", async () => {
    const missing = new Store(path.join(dir, "missing"), [])
    assert.equal(await cleanupIfDue(missing, { retentionDays: RETENTION_DAYS }), false)
    assert.equal(await exists(path.join(dir, "missing")), false)
  })
})

describe("cleanupIfDue", () => {
  it("runs the first time, waits 24 hours, and then runs again", async () => {
    const start = Date.now()
    const options = (now: number) => ({ retentionDays: RETENTION_DAYS, now })

    const firstId = await writeOldBlob("first")
    assert.equal(await cleanupIfDue(store, options(start)), true)
    assert.equal(await exists(blobFile(firstId)), false)

    const secondId = await writeOldBlob("second")
    assert.equal(await cleanupIfDue(store, options(start + 23 * HOUR_MS)), false)
    assert.equal(await exists(blobFile(secondId)), true)

    assert.equal(await cleanupIfDue(store, options(start + 25 * HOUR_MS)), true)
    assert.equal(await exists(blobFile(secondId)), false)
  })

  it("writes the stamp file", async () => {
    const start = Date.now()
    await cleanupIfDue(store, { retentionDays: RETENTION_DAYS, now: start })
    assert.equal(await exists(path.join(dir, "cleanup-stamp")), true)
  })
})
