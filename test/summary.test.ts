import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import type { RevertPlan, RevertStep } from "../src/restore.ts"
import { Store } from "../src/store.ts"
import { countFiles, describeRevert, type RevertFacts, shorten } from "../src/summary.ts"
import type { FileState } from "../src/types.ts"

let root: string
let cwd: string
let store: Store

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-undo-test-")))
  cwd = path.join(root, "project")
  store = new Store(path.join(root, "data"), [])
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function at(...parts: string[]): string {
  return path.join(cwd, ...parts)
}

async function saved(content: string | Buffer): Promise<FileState> {
  return { blob: await store.blobs.write(Buffer.from(content)), mode: "100644" }
}

/** A step of a revert. `current` and `target` are texts, and null means that the file does not exist. */
async function step(
  file: string,
  current: string | null,
  target: string | null,
  changedLater = false,
): Promise<RevertStep> {
  return {
    path: file,
    current: current === null ? null : await saved(current),
    target: target === null ? null : await saved(target),
    changedLater,
  }
}

function facts(plan: Partial<RevertPlan>, extra: Partial<RevertFacts> = {}): RevertFacts {
  return {
    direction: "undo",
    plan: { steps: [], skipped: [], ...plan },
    unsaved: [],
    notes: [],
    cwd,
    ...extra,
  }
}

async function describe_(plan: Partial<RevertPlan>, extra: Partial<RevertFacts> = {}): Promise<string> {
  return describeRevert(store, facts(plan, extra))
}

describe("describeRevert: files", () => {
  test("an undone modification is a line with M and the lines that the message added and removed", async () => {
    // Now the file has four lines. Before the message it had three, and one of them was different.
    const text = await describe_({ steps: [await step(at("a.txt"), "one\nTWO\nthree\nfour\n", "one\ntwo\nthree\n")] })
    assert.equal(text, "  M a.txt  +2 -1\nTotal: +2/-1 across 1 file")
  })

  test("a file that the message created is a line with A and its lines as added", async () => {
    const text = await describe_({ steps: [await step(at("new.txt"), "a\nb\nc\n", null)] })
    assert.equal(text, "  A new.txt  +3\nTotal: +3/-0 across 1 file")
  })

  test("a file that the message deleted is a line with D and its lines as removed", async () => {
    const text = await describe_({ steps: [await step(at("old.txt"), null, "a\nb\n")] })
    assert.equal(text, "  D old.txt  -2\nTotal: +0/-2 across 1 file")
  })

  test("a binary file shows binary and adds nothing to the total", async () => {
    const text = await describe_({
      steps: [await step(at("image.bin"), "\u0000abc\u0000", "\u0000xyz\u0000"), await step(at("a.txt"), "x\n", "y\n")],
    })
    assert.equal(text, "  M image.bin  binary\n  M a.txt      +1 -1\nTotal: +1/-1 across 2 files")
  })

  test("the names are padded to the same width", async () => {
    const text = await describe_({
      steps: [await step(at("a.txt"), "1\n", "2\n"), await step(at("src", "long-name.ts"), "1\n2\n", "1\n")],
    })
    assert.equal(text, "  M a.txt             +1 -1\n  M src/long-name.ts  +1\nTotal: +2/-1 across 2 files")
  })

  test("the total adds up all files", async () => {
    const text = await describe_({
      steps: [
        await step(at("a.txt"), "1\n2\n", "1\n"),
        await step(at("b.txt"), "x\ny\nz\n", null),
        await step(at("c.txt"), null, "q\n"),
      ],
    })
    assert.match(text, /Total: \+4\/-1 across 3 files/)
  })

  test("a redo shows the lines that the undone message had added and removed, as an undo does", async () => {
    // Redo goes from the state before the message (current) to the state after it (target).
    const text = await describe_(
      {
        steps: [
          await step(at("a.txt"), "one\ntwo\nthree\n", "one\nTWO\nthree\nfour\n"),
          await step(at("new.txt"), null, "a\nb\n"),
        ],
      },
      { direction: "redo" },
    )
    assert.equal(text, "  M a.txt    +2 -1\n  A new.txt  +2\nTotal: +4/-1 across 2 files")
  })

  test("a file that is unchanged between its states has no counts", async () => {
    const text = await describe_({ steps: [await step(at("a.txt"), "same\n", "same\n")] })
    assert.equal(text, "  M a.txt\nTotal: +0/-0 across 1 file")
  })

  test("the total says only the number of files when git cannot count the lines", async () => {
    const missing: FileState = { blob: "0123456789abcdef0123456789abcdef01234567", mode: "100644" }
    const plan: RevertPlan = {
      steps: [{ path: at("a.txt"), current: missing, target: await saved("x\n"), changedLater: false }],
      skipped: [],
    }
    const text = await describeRevert(store, facts(plan))
    assert.equal(text, "  M a.txt\nTotal: 1 file")
  })

  test("a plan without steps and without remarks gives an empty text", async () => {
    assert.equal(await describe_({}), "")
  })
})

describe("describeRevert: many files", () => {
  async function manySteps(count: number): Promise<RevertStep[]> {
    const steps: RevertStep[] = []
    for (let index = 1; index <= count; index += 1) {
      steps.push(await step(at(`file-${String(index).padStart(2, "0")}.txt`), "line\n", null))
    }
    return steps
  }

  test("12 files are all listed", async () => {
    const lines = (await describe_({ steps: await manySteps(12) })).split("\n")
    assert.equal(lines.length, 13)
    assert.equal(lines.at(-1), "Total: +12/-0 across 12 files")
    assert.ok(!lines.some((line) => line.includes("more")))
  })

  test("only 12 files are listed and one line names the others", async () => {
    const lines = (await describe_({ steps: await manySteps(14) })).split("\n")
    assert.equal(lines.length, 12 + 2)
    assert.match(lines[0] as string, /file-01\.txt/)
    assert.match(lines[11] as string, /file-12\.txt/)
    assert.equal(lines[12], "  … and 2 more files")
    assert.equal(lines[13], "Total: +14/-0 across 14 files")
  })

  test("one more file than the list shows is named with the singular", async () => {
    const lines = (await describe_({ steps: await manySteps(13) })).split("\n")
    assert.equal(lines[12], "  … and 1 more file")
  })
})

describe("describeRevert: remarks", () => {
  test("a file that changed later is named for an undo", async () => {
    const text = await describe_({
      steps: [await step(at("a.txt"), "edited\n", "old\n", true), await step(at("b.txt"), "x\n", "y\n")],
    })
    assert.equal(text.split("\n\n")[1], "Changed again after the message. These newer changes go away too: a.txt")
  })

  test("a file that changed later is named for a redo", async () => {
    const text = await describe_({ steps: [await step(at("a.txt"), "edited\n", "old\n", true)] }, { direction: "redo" })
    assert.equal(text.split("\n\n")[1], "Changed again after the undo. These newer changes go away too: a.txt")
  })

  test("no remark appears when no file changed later", async () => {
    const text = await describe_({ steps: [await step(at("a.txt"), "x\n", "y\n")] })
    assert.equal(text.includes("Changed again"), false)
  })

  test("more than five files that changed later are cut off with a count", async () => {
    const steps: RevertStep[] = []
    for (const name of ["a", "b", "c", "d", "e", "f", "g"])
      steps.push(await step(at(`${name}.txt`), "1\n", "2\n", true))
    const text = await describe_({ steps })
    assert.match(text, /These newer changes go away too: a\.txt, b\.txt, c\.txt, d\.txt, e\.txt and 2 more$/)
  })

  test("a skipped file is named with its reason", async () => {
    const text = await describe_({ skipped: [{ path: at("dir"), reason: "is not a regular file now" }] })
    assert.equal(text, "Not reverted: dir is not a regular file now")
  })

  test("the remarks come after the file lines, separated by an empty line", async () => {
    const text = await describe_({
      steps: [await step(at("a.txt"), "x\n", "y\n")],
      skipped: [{ path: at("b.txt"), reason: "has no saved content any more" }],
    })
    assert.equal(
      text,
      "  M a.txt  +1 -1\nTotal: +1/-1 across 1 file\n\nNot reverted: b.txt has no saved content any more",
    )
  })

  test("unsaved files are named", async () => {
    const text = await describe_({}, { unsaved: [at("big.bin"), at("other.bin")] })
    assert.equal(text, "Not reverted, because pi-undo did not save them: big.bin, other.bin")
  })

  test("an unsaved path that is also a step or a skipped file is not listed twice", async () => {
    const text = await describe_(
      {
        steps: [await step(at("a.txt"), "x\n", "y\n")],
        skipped: [{ path: at("b.txt"), reason: "is too large now" }],
      },
      { unsaved: [at("a.txt"), at("b.txt"), at("c.bin")] },
    )
    assert.match(text, /Not reverted, because pi-undo did not save them: c\.bin$/)
    assert.equal(text.match(/a\.txt/g)?.length, 1)
    assert.equal(text.match(/b\.txt/g)?.length, 1)
  })

  test("no unsaved remark appears when every unsaved path is planned", async () => {
    const text = await describe_(
      { skipped: [{ path: at("b.txt"), reason: "is too large now" }] },
      { unsaved: [at("b.txt")] },
    )
    assert.equal(text.includes("did not save"), false)
  })

  test("notes are appended after the other remarks", async () => {
    const text = await describe_(
      { skipped: [{ path: at("b.txt"), reason: "is too large now" }] },
      { notes: ["First note.", "Second note."] },
    )
    assert.equal(text, "Not reverted: b.txt is too large now\nFirst note.\nSecond note.")
  })

  test("notes alone make the text", async () => {
    assert.equal(await describe_({}, { notes: ["Only a note."] }), "Only a note.")
  })
})

describe("describeRevert: paths", () => {
  test("a path inside the working directory is shown relative to it", async () => {
    const text = await describe_({ steps: [await step(at("src", "deep", "a.ts"), "1\n", "2\n")] })
    assert.match(text, /^ {2}M src\/deep\/a\.ts {2}\+1 -1/)
  })

  test("a path in the home directory is shown with a tilde", async () => {
    const outside = path.join(os.homedir(), "pi-undo-test-no-such-dir", "notes.txt")
    const text = await describe_({ steps: [await step(outside, "1\n", "2\n")] })
    assert.match(text, /^ {2}M ~\/pi-undo-test-no-such-dir\/notes\.txt {2}\+1 -1/)
  })

  test("a path elsewhere is shown in full", async () => {
    const outside = path.join(root, "elsewhere", "a.txt")
    const text = await describe_({ steps: [await step(outside, "1\n", "2\n")] })
    assert.ok(text.startsWith(`  M ${outside}`))
  })

  test("the same display rules apply to the names in remarks", async () => {
    const home = path.join(os.homedir(), "pi-undo-test-no-such-dir", "x.txt")
    const text = await describe_(
      { skipped: [{ path: home, reason: "is too large now" }] },
      { unsaved: [at("big.bin")] },
    )
    assert.equal(
      text,
      "Not reverted: ~/pi-undo-test-no-such-dir/x.txt is too large now\nNot reverted, because pi-undo did not save them: big.bin",
    )
  })
})

describe("shorten", () => {
  test("a short text stays as it is", () => {
    assert.equal(shorten("hello world", 20), "hello world")
    assert.equal(shorten("exactly ten", 11), "exactly ten")
  })

  test("a long text is cut to the length with an ellipsis", () => {
    const result = shorten("abcdefghijklmnopqrstuvwxyz", 10)
    assert.equal(result, "abcdefghi…")
    assert.equal(result.length, 10)
  })

  test("white space is collapsed to single spaces and the ends are trimmed", () => {
    assert.equal(shorten("  line one\n\n  line\ttwo  \n", 50), "line one line two")
  })

  test("an empty text stays empty", () => {
    assert.equal(shorten("   \n ", 10), "")
  })
})

describe("countFiles", () => {
  test("one file is singular", () => {
    assert.equal(countFiles(1), "1 file")
  })

  test("other counts are plural", () => {
    assert.equal(countFiles(0), "0 files")
    assert.equal(countFiles(2), "2 files")
    assert.equal(countFiles(100), "100 files")
  })
})
