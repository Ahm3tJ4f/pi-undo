import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { BlobStore } from "../src/blobs.ts"
import {
  canonicalPath,
  captureFile,
  deleteFile,
  isInside,
  removeEmptyParents,
  resolveToolPath,
  UnsavedFileError,
  writeFileState,
} from "../src/files.ts"

let root: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-undo-test-")))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function at(...parts: string[]): string {
  return path.join(root, ...parts)
}

function mode(file: string): number {
  return lstatSync(file).mode & 0o777
}

describe("resolveToolPath", () => {
  test("a relative path is resolved against the working directory", () => {
    assert.equal(resolveToolPath("src/a.ts", "/work/project"), "/work/project/src/a.ts")
    assert.equal(resolveToolPath("../a.ts", "/work/project"), "/work/a.ts")
  })

  test("an absolute path stays as it is", () => {
    assert.equal(resolveToolPath("/etc/hosts", "/work/project"), "/etc/hosts")
  })

  test("a tilde means the home directory", () => {
    assert.equal(resolveToolPath("~", "/work"), os.homedir())
    assert.equal(resolveToolPath("~/notes/a.txt", "/work"), path.join(os.homedir(), "notes", "a.txt"))
  })

  test("a leading @ is removed", () => {
    assert.equal(resolveToolPath("@src/a.ts", "/work/project"), "/work/project/src/a.ts")
    assert.equal(resolveToolPath("@/etc/hosts", "/work/project"), "/etc/hosts")
    assert.equal(resolveToolPath("@~/a.txt", "/work"), path.join(os.homedir(), "a.txt"))
  })

  test("a file URL becomes a path", () => {
    assert.equal(resolveToolPath(pathToFileURL("/tmp/a b.txt").href, "/work"), "/tmp/a b.txt")
  })

  test("a no-break space becomes a normal space", () => {
    assert.equal(resolveToolPath("Screenshot\u00A02024.png", "/work"), "/work/Screenshot 2024.png")
    assert.equal(resolveToolPath("a\u2009b\u3000c", "/work"), "/work/a b c")
  })
})

describe("canonicalPath", () => {
  test("an existing file behind a symbolic link to a directory gets its real path", async () => {
    mkdirSync(at("real"))
    writeFileSync(at("real", "a.txt"), "x")
    symlinkSync(at("real"), at("link"))
    assert.equal(await canonicalPath(at("link", "a.txt")), at("real", "a.txt"))
  })

  test("a missing file below a symbolic link to a directory gets the real directory", async () => {
    mkdirSync(at("real"))
    symlinkSync(at("real"), at("link"))
    assert.equal(await canonicalPath(at("link", "new.txt")), at("real", "new.txt"))
    assert.equal(await canonicalPath(at("link", "deep", "er", "new.txt")), at("real", "deep", "er", "new.txt"))
  })

  test("a path that does not exist at all is returned as an absolute path", async () => {
    assert.equal(await canonicalPath(at("no", "such", "file")), at("no", "such", "file"))
  })

  test("a relative path becomes absolute", async () => {
    assert.equal(
      await canonicalPath("pi-undo-no-such-file"),
      path.join(realpathSync(process.cwd()), "pi-undo-no-such-file"),
    )
  })

  test("a symbolic link to a file is resolved", async () => {
    writeFileSync(at("target.txt"), "x")
    symlinkSync(at("target.txt"), at("alias.txt"))
    assert.equal(await canonicalPath(at("alias.txt")), at("target.txt"))
  })
})

describe("isInside", () => {
  test("a path below the directory is inside", () => {
    assert.equal(isInside("/a/b", "/a/b/c"), true)
    assert.equal(isInside("/a/b", "/a/b/c/d.txt"), true)
  })

  test("the directory itself is not inside", () => {
    assert.equal(isInside("/a/b", "/a/b"), false)
  })

  test("a sibling with the same name prefix is not inside", () => {
    assert.equal(isInside("/a/b", "/a/bc"), false)
  })

  test("a path outside the directory is not inside", () => {
    assert.equal(isInside("/a/b", "/a"), false)
    assert.equal(isInside("/a/b", "/x/y"), false)
  })
})

describe("captureFile", () => {
  const MAX = 1000

  function blobs(): BlobStore {
    return new BlobStore(at("objects"))
  }

  test("a missing file gives null", async () => {
    assert.equal(await captureFile(blobs(), at("missing.txt"), MAX), null)
  })

  test("a path below a regular file gives null", async () => {
    writeFileSync(at("file"), "x")
    assert.equal(await captureFile(blobs(), at("file", "inside"), MAX), null)
  })

  test("a regular file gets mode 100644 and its content is saved", async () => {
    writeFileSync(at("a.txt"), "content")
    const store = blobs()
    const state = await captureFile(store, at("a.txt"), MAX)
    assert.equal(state?.mode, "100644")
    assert.deepEqual(await store.read(state?.blob as string), Buffer.from("content"))
  })

  test("an executable file gets mode 100755", async () => {
    writeFileSync(at("run.sh"), "#!/bin/sh\n")
    chmodSync(at("run.sh"), 0o755)
    assert.equal((await captureFile(blobs(), at("run.sh"), MAX))?.mode, "100755")
  })

  test("a symbolic link gets mode 120000 and its target is the content", async () => {
    symlinkSync("../somewhere/else", at("link"))
    const store = blobs()
    const state = await captureFile(store, at("link"), MAX)
    assert.equal(state?.mode, "120000")
    assert.deepEqual(await store.read(state?.blob as string), Buffer.from("../somewhere/else"))
  })

  test("a symbolic link to a directory is saved as a link, not followed", async () => {
    mkdirSync(at("dir"))
    symlinkSync(at("dir"), at("link"))
    assert.equal((await captureFile(blobs(), at("link"), MAX))?.mode, "120000")
  })

  test("a directory is refused with the reason that it is not a regular file", async () => {
    mkdirSync(at("dir"))
    await assert.rejects(captureFile(blobs(), at("dir"), MAX), (error: unknown) => {
      assert.ok(error instanceof UnsavedFileError)
      assert.equal(error.reason, "is not a regular file")
      assert.equal(error.file, at("dir"))
      return true
    })
  })

  test("a file larger than the limit is refused with the reason that it is too large", async () => {
    writeFileSync(at("big.bin"), Buffer.alloc(MAX + 1))
    await assert.rejects(captureFile(blobs(), at("big.bin"), MAX), (error: unknown) => {
      assert.ok(error instanceof UnsavedFileError)
      assert.equal(error.reason, "is too large")
      return true
    })
  })

  test("a file that is exactly as large as the limit is saved", async () => {
    writeFileSync(at("exact.bin"), Buffer.alloc(MAX))
    assert.equal((await captureFile(blobs(), at("exact.bin"), MAX))?.mode, "100644")
  })
})

describe("writeFileState", () => {
  const FILE = { blob: "0".repeat(40), mode: "100644" } as const

  test("it creates the parent directories", async () => {
    await writeFileState(at("a", "b", "c.txt"), FILE, Buffer.from("deep"))
    assert.equal(readFileSync(at("a", "b", "c.txt"), "utf8"), "deep")
  })

  test("a normal file gets no execute bit", async () => {
    await writeFileState(at("a.txt"), FILE, Buffer.from("x"))
    assert.equal(mode(at("a.txt")) & 0o111, 0)
  })

  test("an executable state sets the execute bits where the read bits are set", async () => {
    await writeFileState(at("run.sh"), { ...FILE, mode: "100755" }, Buffer.from("#!/bin/sh\n"))
    assert.ok(mode(at("run.sh")) & 0o100)
    assert.equal(mode(at("run.sh")) & 0o111, (mode(at("run.sh")) & 0o444) >> 2)
  })

  test("the execute bits of an existing file are removed by a normal state", async () => {
    writeFileSync(at("run.sh"), "old")
    chmodSync(at("run.sh"), 0o755)
    await writeFileState(at("run.sh"), FILE, Buffer.from("new"))
    assert.equal(readFileSync(at("run.sh"), "utf8"), "new")
    assert.equal(mode(at("run.sh")), 0o644)
  })

  test("a file without write permission gets the content and keeps its permissions", async () => {
    writeFileSync(at("locked.txt"), "old")
    chmodSync(at("locked.txt"), 0o444)
    await writeFileState(at("locked.txt"), FILE, Buffer.from("new"))
    assert.equal(readFileSync(at("locked.txt"), "utf8"), "new")
    assert.equal(mode(at("locked.txt")), 0o444)
  })

  test("the execute bit is added to an existing file", async () => {
    writeFileSync(at("tool"), "old")
    chmodSync(at("tool"), 0o644)
    await writeFileState(at("tool"), { ...FILE, mode: "100755" }, Buffer.from("new"))
    assert.equal(mode(at("tool")), 0o755)
  })

  test("the other permission bits of an existing file are kept", async () => {
    writeFileSync(at("private.txt"), "old")
    chmodSync(at("private.txt"), 0o600)
    await writeFileState(at("private.txt"), FILE, Buffer.from("new"))
    assert.equal(mode(at("private.txt")), 0o600)

    await writeFileState(at("private.txt"), { ...FILE, mode: "100755" }, Buffer.from("newer"))
    assert.equal(mode(at("private.txt")), 0o700)
  })

  test("a symbolic link state writes a link with the content as target", async () => {
    await writeFileState(at("link"), { ...FILE, mode: "120000" }, Buffer.from("target/file"))
    assert.equal(lstatSync(at("link")).isSymbolicLink(), true)
    assert.equal(readlinkSync(at("link")), "target/file")
  })

  test("a symbolic link state replaces a file", async () => {
    writeFileSync(at("name"), "file")
    await writeFileState(at("name"), { ...FILE, mode: "120000" }, Buffer.from("elsewhere"))
    assert.equal(readlinkSync(at("name")), "elsewhere")
  })

  test("a symbolic link state replaces another symbolic link", async () => {
    symlinkSync("old", at("name"))
    await writeFileState(at("name"), { ...FILE, mode: "120000" }, Buffer.from("new"))
    assert.equal(readlinkSync(at("name")), "new")
  })

  test("a file state replaces a symbolic link and does not write through it", async () => {
    writeFileSync(at("target.txt"), "target")
    symlinkSync(at("target.txt"), at("name"))
    await writeFileState(at("name"), FILE, Buffer.from("plain file"))
    assert.equal(lstatSync(at("name")).isSymbolicLink(), false)
    assert.equal(readFileSync(at("name"), "utf8"), "plain file")
    assert.equal(readFileSync(at("target.txt"), "utf8"), "target")
  })

  test("a file state replaces an empty directory", async () => {
    mkdirSync(at("name"))
    await writeFileState(at("name"), FILE, Buffer.from("now a file"))
    assert.equal(lstatSync(at("name")).isFile(), true)
    assert.equal(readFileSync(at("name"), "utf8"), "now a file")
  })

  test("a symbolic link state replaces an empty directory", async () => {
    mkdirSync(at("name"))
    await writeFileState(at("name"), { ...FILE, mode: "120000" }, Buffer.from("elsewhere"))
    assert.equal(readlinkSync(at("name")), "elsewhere")
  })

  test("a directory that is not empty is not replaced", async () => {
    mkdirSync(at("name"))
    writeFileSync(at("name", "child"), "x")
    await assert.rejects(writeFileState(at("name"), FILE, Buffer.from("x")))
    assert.equal(readFileSync(at("name", "child"), "utf8"), "x")
  })
})

describe("deleteFile", () => {
  test("it deletes a file", async () => {
    writeFileSync(at("a.txt"), "x")
    await deleteFile(at("a.txt"))
    assert.equal(existsSync(at("a.txt")), false)
  })

  test("a missing file is not an error", async () => {
    await deleteFile(at("missing.txt"))
    await deleteFile(at("no-directory", "missing.txt"))
  })

  test("it deletes a symbolic link and keeps its target", async () => {
    writeFileSync(at("target.txt"), "x")
    symlinkSync(at("target.txt"), at("link"))
    await deleteFile(at("link"))
    assert.equal(existsSync(at("target.txt")), true)
    assert.equal(lstatSync(at("target.txt")).isFile(), true)
    assert.deepEqual(readdirSync(root).sort(), ["target.txt"])
  })
})

describe("removeEmptyParents", () => {
  test("it removes the empty parents below the boundary and keeps the boundary", async () => {
    mkdirSync(at("base", "a", "b", "c"), { recursive: true })
    await removeEmptyParents(at("base", "a", "b", "c", "file.txt"), [at("base")])
    assert.equal(existsSync(at("base")), true)
    assert.equal(existsSync(at("base", "a")), false)
  })

  test("it stops at a directory that is not empty", async () => {
    mkdirSync(at("base", "a", "b", "c"), { recursive: true })
    writeFileSync(at("base", "a", "other.txt"), "x")
    await removeEmptyParents(at("base", "a", "b", "c", "file.txt"), [at("base")])
    assert.equal(existsSync(at("base", "a", "b")), false)
    assert.equal(existsSync(at("base", "a")), true)
  })

  test("it keeps the empty directories that were made before the given time, and the directories above them", async () => {
    mkdirSync(at("base", "old"), { recursive: true })
    await sleep(20)
    const madeAfterOld = Date.now()
    await sleep(20)
    mkdirSync(at("base", "old", "new"))
    await removeEmptyParents(at("base", "old", "new", "file.txt"), [at("base")], madeAfterOld)
    assert.equal(existsSync(at("base", "old", "new")), false)
    assert.equal(existsSync(at("base", "old")), true)
  })

  test("it never removes a boundary that is empty", async () => {
    mkdirSync(at("base", "a"), { recursive: true })
    await removeEmptyParents(at("base", "a", "file.txt"), [at("base"), at("base", "a")])
    assert.equal(existsSync(at("base", "a")), true)
  })

  test("it does nothing for a file outside all boundaries", async () => {
    mkdirSync(at("other", "a"), { recursive: true })
    mkdirSync(at("base"))
    await removeEmptyParents(at("other", "a", "file.txt"), [at("base")])
    assert.equal(existsSync(at("other", "a")), true)
  })

  test("it does nothing without boundaries", async () => {
    mkdirSync(at("a", "b"), { recursive: true })
    await removeEmptyParents(at("a", "b", "file.txt"), [])
    assert.equal(existsSync(at("a", "b")), true)
  })

  test("it does not remove the file that is in the first parent", async () => {
    mkdirSync(at("base", "a"), { recursive: true })
    writeFileSync(at("base", "a", "file.txt"), "x")
    await removeEmptyParents(at("base", "a", "file.txt"), [at("base")])
    assert.equal(existsSync(at("base", "a", "file.txt")), true)
  })
})
