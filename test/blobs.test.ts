import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { BlobStore } from "../src/blobs.ts"
import { Store } from "../src/store.ts"

let root: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-undo-test-")))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function newBlobStore(): BlobStore {
  return new BlobStore(path.join(root, "objects"))
}

function blobFile(id: string): string {
  return path.join(root, "objects", id.slice(0, 2), id.slice(2))
}

function gitHashObject(content: Buffer): string {
  return execFileSync("git", ["hash-object", "--stdin"], { input: content }).toString("utf8").trim()
}

test("a written blob is read back with the same content", async () => {
  const blobs = newBlobStore()
  const content = Buffer.from("hello\nworld\n")
  const id = await blobs.write(content)
  assert.deepEqual(await blobs.read(id), content)
})

test("binary content and empty content survive a round trip", async () => {
  const blobs = newBlobStore()
  const binary = Buffer.from([0, 1, 2, 0, 255, 254, 0, 10])
  assert.deepEqual(await blobs.read(await blobs.write(binary)), binary)
  assert.deepEqual(await blobs.read(await blobs.write(Buffer.alloc(0))), Buffer.alloc(0))
})

test("the blob id is the id that git hash-object gives", async () => {
  const blobs = newBlobStore()
  for (const content of [
    Buffer.from("hello\n"),
    Buffer.alloc(0),
    Buffer.from([0, 255, 0, 1]),
    Buffer.alloc(100_000, "x"),
  ]) {
    assert.equal(await blobs.write(content), gitHashObject(content))
  }
})

test("a blob that exists is not written again", async () => {
  const blobs = newBlobStore()
  const id = await blobs.write(Buffer.from("same"))
  const before = statSync(blobFile(id))
  await blobs.write(Buffer.from("same"))
  assert.equal(statSync(blobFile(id)).ino, before.ino)
})

test("writing an existing blob again refreshes its modification time", async () => {
  const blobs = newBlobStore()
  const id = await blobs.write(Buffer.from("same"))
  const old = new Date(Date.now() - 10 * 24 * 3600 * 1000)
  utimesSync(blobFile(id), old, old)

  await blobs.write(Buffer.from("same"))
  assert.ok(Date.now() - statSync(blobFile(id)).mtimeMs < 60_000)
})

test("touch refreshes the modification time and reports whether the blob exists", async () => {
  const blobs = newBlobStore()
  const id = await blobs.write(Buffer.from("content"))
  const old = new Date(Date.now() - 5 * 24 * 3600 * 1000)
  utimesSync(blobFile(id), old, old)

  assert.equal(await blobs.touch(id), true)
  assert.ok(Date.now() - statSync(blobFile(id)).mtimeMs < 60_000)
  assert.equal(await blobs.touch("0".repeat(40)), false)
})

test("reading an unknown blob gives undefined", async () => {
  const blobs = newBlobStore()
  assert.equal(await blobs.read("0123456789abcdef0123456789abcdef01234567"), undefined)
})

test("git reads a blob that the store wrote", async () => {
  const store = new Store(path.join(root, "data"), [])
  await store.ensure()
  const content = Buffer.from("written by pi-undo\nä\n")
  const id = await store.blobs.write(content)

  const output = execFileSync("git", ["cat-file", "blob", id], { env: store.gitEnv() })
  assert.deepEqual(output, content)
})

test("the store reads a loose blob that git wrote", async () => {
  const store = new Store(path.join(root, "data"), [])
  await store.ensure()
  const content = Buffer.from("written by git\n")
  const id = execFileSync("git", ["hash-object", "-w", "--stdin"], { env: store.gitEnv(), input: content })
    .toString("utf8")
    .trim()

  assert.deepEqual(await store.blobs.read(id), content)
})

test("a blob is saved in a directory named by the first two characters of its id", async () => {
  const blobs = newBlobStore()
  const id = await blobs.write(Buffer.from("layout"))
  assert.ok(statSync(blobFile(id)).isFile())
})
