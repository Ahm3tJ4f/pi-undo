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
import { captureFile } from "../src/files.ts"
import { applyRevert, planRevert, RevertError, type RevertPlan, revertChanges } from "../src/restore.ts"
import { Store } from "../src/store.ts"
import type { FileChange, FileState } from "../src/types.ts"

const MAX_BYTES = 1024 * 1024

let root: string
let project: string
let store: Store

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-undo-test-")))
  project = path.join(root, "project")
  mkdirSync(project)
  store = new Store(path.join(root, "data"), [])
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function at(...parts: string[]): string {
  return path.join(project, ...parts)
}

function put(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

/** The state of the file on disk, saved in the store. */
async function stateOf(file: string): Promise<FileState> {
  return captureFile(store.blobs, file, MAX_BYTES)
}

/** A change whose states are the contents of the file now (`after`) and a text (`before`, null for no file). */
async function changeTo(file: string, before: string | null, after: string | null): Promise<FileChange> {
  const states: FileState[] = []
  for (const content of [before, after]) {
    states.push(content === null ? null : { blob: await store.blobs.write(Buffer.from(content)), mode: "100644" })
  }
  return { path: file, before: states[0] as FileState, after: states[1] as FileState }
}

/** Everything under the directory as `relative path -> text`, for comparing whole trees. */
function snapshot(directory: string): Record<string, string> {
  const result: Record<string, string> = {}
  const visit = (current: string): void => {
    for (const name of listNames(current)) {
      const full = path.join(current, name)
      const relative = path.relative(directory, full)
      const stats = lstatSync(full)
      if (stats.isDirectory()) {
        result[`${relative}/`] = ""
        visit(full)
      } else if (stats.isSymbolicLink()) result[relative] = `-> ${readlinkSync(full)}`
      else result[relative] = readFileSync(full, "utf8")
    }
  }
  visit(directory)
  return result
}

function listNames(directory: string): string[] {
  return readdirSync(directory).sort()
}

describe("planRevert", () => {
  test("a file that is in the before state already needs no step", async () => {
    put(at("a.txt"), "old")
    const plan = await planRevert(store, [await changeTo(at("a.txt"), "old", "new")])
    assert.deepEqual(plan, { steps: [], skipped: [] })
  })

  test("a file that does not exist and had no before state needs no step", async () => {
    const plan = await planRevert(store, [await changeTo(at("gone.txt"), null, "x")])
    assert.deepEqual(plan, { steps: [], skipped: [] })
  })

  test("a file in the after state gets a step to the before state", async () => {
    put(at("a.txt"), "new")
    const change = await changeTo(at("a.txt"), "old", "new")
    const plan = await planRevert(store, [change])
    assert.deepEqual(plan.skipped, [])
    assert.deepEqual(plan.steps, [
      { path: at("a.txt"), current: change.after, target: change.before, changedLater: false },
    ])
  })

  test("a file that the agent created gets a step that deletes it", async () => {
    put(at("new.txt"), "created")
    const plan = await planRevert(store, [await changeTo(at("new.txt"), null, "created")])
    assert.equal(plan.steps[0]?.target, null)
    assert.equal(plan.steps[0]?.changedLater, false)
  })

  test("a file that the agent deleted gets a step that writes it again", async () => {
    const change = await changeTo(at("deleted.txt"), "was here", null)
    const plan = await planRevert(store, [change])
    assert.equal(plan.steps[0]?.current, null)
    assert.deepEqual(plan.steps[0]?.target, change.before)
    assert.equal(plan.steps[0]?.changedLater, false)
  })

  test("a file that differs from the after state is marked as changed later", async () => {
    put(at("a.txt"), "edited by hand")
    const plan = await planRevert(store, [await changeTo(at("a.txt"), "old", "new")])
    assert.equal(plan.steps.length, 1)
    assert.equal(plan.steps[0]?.changedLater, true)
  })

  test("a file that was deleted by hand after the agent wrote it is marked as changed later", async () => {
    const plan = await planRevert(store, [await changeTo(at("a.txt"), "old", "new")])
    assert.equal(plan.steps[0]?.current, null)
    assert.equal(plan.steps[0]?.changedLater, true)
  })

  test("a before blob that the store does not have is skipped with a reason", async () => {
    put(at("a.txt"), "new")
    const change: FileChange = {
      path: at("a.txt"),
      before: { blob: "0123456789abcdef0123456789abcdef01234567", mode: "100644" },
      after: await stateOf(at("a.txt")),
    }
    const plan = await planRevert(store, [change])
    assert.deepEqual(plan, { steps: [], skipped: [{ path: at("a.txt"), reason: "has no saved content any more" }] })
  })

  test("a directory with other files at the path is skipped", async () => {
    put(at("dir", "kept.txt"), "a file that the revert does not delete")
    const plan = await planRevert(store, [await changeTo(at("dir"), "old", "new")])
    assert.deepEqual(plan, { steps: [], skipped: [{ path: at("dir"), reason: "is a directory now" }] })
  })

  test("an empty directory at the path gives way to the file", async () => {
    mkdirSync(at("dir"))
    const plan = await planRevert(store, [await changeTo(at("dir"), "old", "new")])
    assert.deepEqual(plan.skipped, [])
    assert.deepEqual(
      plan.steps.map((step) => ({ path: step.path, current: step.current, changedLater: step.changedLater })),
      [{ path: at("dir"), current: null, changedLater: true }],
    )
  })

  test("a directory at the path of a file that did not exist before stays, without a remark", async () => {
    put(at("dir", "kept.txt"), "kept")
    const plan = await planRevert(store, [await changeTo(at("dir"), null, "new")])
    assert.deepEqual(plan, { steps: [], skipped: [] })
  })

  test("a file that is too large now is skipped", async () => {
    put(at("big.bin"), "x".repeat(65 * 1024 * 1024))
    const plan = await planRevert(store, [await changeTo(at("big.bin"), "old", "new")])
    assert.deepEqual(plan, { steps: [], skipped: [{ path: at("big.bin"), reason: "is too large now" }] })
  })

  test("the current content is saved in the store so that it can be restored", async () => {
    put(at("a.txt"), "edited by hand")
    const plan = await planRevert(store, [await changeTo(at("a.txt"), "old", "new")])
    const current = plan.steps[0]?.current
    assert.deepEqual(await store.read(current?.blob as string), Buffer.from("edited by hand"))
  })

  test("a symbolic link is compared by its target", async () => {
    symlinkSync("target-a", at("link"))
    const before = { blob: await store.blobs.write(Buffer.from("target-a")), mode: "120000" } as const
    const plan = await planRevert(store, [{ path: at("link"), before, after: null }])
    assert.deepEqual(plan.steps, []) // the link is in the before state already
  })

  test("each change is planned on its own: one skipped file does not stop the others", async () => {
    put(at("dir", "kept.txt"), "kept")
    put(at("b.txt"), "new")
    const plan = await planRevert(store, [
      await changeTo(at("dir"), "o", "n"),
      await changeTo(at("b.txt"), "old", "new"),
    ])
    assert.equal(plan.skipped.length, 1)
    assert.deepEqual(
      plan.steps.map((step) => step.path),
      [at("b.txt")],
    )
  })
})

describe("applyRevert", () => {
  async function plan(...changes: FileChange[]): Promise<RevertPlan> {
    return planRevert(store, changes)
  }

  test("it writes the old content and deletes created files", async () => {
    put(at("edited.txt"), "new")
    put(at("created.txt"), "created")
    const revert = await plan(
      await changeTo(at("edited.txt"), "old", "new"),
      await changeTo(at("created.txt"), null, "created"),
      await changeTo(at("deleted.txt"), "was here", null),
    )
    await applyRevert(store, revert, [project])
    assert.equal(readFileSync(at("edited.txt"), "utf8"), "old")
    assert.equal(existsSync(at("created.txt")), false)
    assert.equal(readFileSync(at("deleted.txt"), "utf8"), "was here")
  })

  test("it removes the empty parent directories below a kept directory but not the kept directory", async () => {
    put(at("a", "b", "created.txt"), "created")
    put(at("a", "keep.txt"), "keep")
    put(at("x", "y", "created.txt"), "created")
    await applyRevert(
      store,
      await plan(
        await changeTo(at("a", "b", "created.txt"), null, "created"),
        await changeTo(at("x", "y", "created.txt"), null, "created"),
      ),
      [project],
    )
    assert.equal(existsSync(at("a", "b")), false)
    assert.equal(existsSync(at("a")), true)
    assert.equal(existsSync(at("x")), false)
    assert.equal(existsSync(project), true)
  })

  test("it keeps an empty parent directory that is not below a kept directory", async () => {
    put(at("a", "created.txt"), "created")
    await applyRevert(store, await plan(await changeTo(at("a", "created.txt"), null, "created")), [])
    assert.equal(existsSync(at("a")), true)
  })

  test("it writes into directories that do not exist any more", async () => {
    const revert = await plan(await changeTo(at("gone", "deep", "file.txt"), "back", null))
    await applyRevert(store, revert, [project])
    assert.equal(readFileSync(at("gone", "deep", "file.txt"), "utf8"), "back")
  })

  test("the returned changes describe what happened, so that reverting them restores the state before", async () => {
    put(at("edited.txt"), "edited by hand")
    put(at("created.txt"), "created")
    put(at("a", "created-too.txt"), "created too")
    const before = snapshot(project)
    const revert = await plan(
      await changeTo(at("edited.txt"), "old", "new"),
      await changeTo(at("created.txt"), null, "created"),
      await changeTo(at("a", "created-too.txt"), null, "created too"),
      await changeTo(at("deleted.txt"), "was here", null),
    )

    const applied = await applyRevert(store, revert, [project])
    assert.notDeepEqual(snapshot(project), before)
    assert.equal(applied.length, 4)

    assert.deepEqual(await revertChanges(store, applied, [project]), [])
    assert.deepEqual(snapshot(project), { ...before, "a/": "" })
  })

  test("the returned changes have the current state as before and the target as after", async () => {
    put(at("edited.txt"), "new")
    const change = await changeTo(at("edited.txt"), "old", "new")
    const applied = await applyRevert(store, await plan(change), [project])
    assert.deepEqual(applied, [{ path: at("edited.txt"), before: change.after, after: change.before }])
  })

  test("a file can be replaced by a directory tree", async () => {
    // Before the agent ran, `thing` was a directory with a file. Now `thing` is a file.
    put(at("thing"), "now a file")
    const revert = await plan(
      await changeTo(at("thing/inner.txt"), "inside", null),
      await changeTo(at("thing"), null, "now a file"),
    )
    await applyRevert(store, revert, [project])
    assert.equal(readFileSync(at("thing", "inner.txt"), "utf8"), "inside")
  })

  test("a directory tree can be replaced by a file", async () => {
    // Before the agent ran, `thing` was a file. Now `thing` is a directory with a file.
    put(at("thing", "inner.txt"), "inside")
    const wasFile = await changeTo(at("thing"), "was a file", null)
    const revert: RevertPlan = {
      steps: [
        { path: at("thing"), current: null, target: wasFile.before, changedLater: false },
        {
          path: at("thing", "inner.txt"),
          current: await stateOf(at("thing", "inner.txt")),
          target: null,
          changedLater: false,
        },
      ],
      skipped: [],
    }
    await applyRevert(store, revert, [project])
    assert.equal(lstatSync(at("thing")).isFile(), true)
    assert.equal(readFileSync(at("thing"), "utf8"), "was a file")
  })

  test("a plan can bring back a file where the same revert empties a directory", async () => {
    put(at("thing", "inner.txt"), "inside")
    const revert = await planRevert(store, [
      await changeTo(at("thing/inner.txt"), null, "inside"),
      await changeTo(at("thing"), "was a file", null),
    ])
    await applyRevert(store, revert, [project])
    assert.equal(readFileSync(at("thing"), "utf8"), "was a file")
  })

  test("the mode of a saved executable file comes back", async () => {
    put(at("run.sh"), "#!/bin/sh\n")
    chmodSync(at("run.sh"), 0o755)
    const executable = await stateOf(at("run.sh"))
    rmSync(at("run.sh"))
    const revert = await plan({ path: at("run.sh"), before: executable, after: null })
    await applyRevert(store, revert, [project])
    assert.equal(lstatSync(at("run.sh")).mode & 0o100, 0o100)
  })

  test("a failing step throws a RevertError and the steps before it are rolled back", async () => {
    put(at("first.txt"), "first new")
    put(at("created.txt"), "created")
    put(at("blocker"), "a regular file where a directory is needed")
    const before = snapshot(project)
    const revert = await plan(
      await changeTo(at("first.txt"), "first old", "first new"),
      await changeTo(at("created.txt"), null, "created"),
      await changeTo(at("blocker/sub.txt"), "sub", null),
    )
    assert.equal(revert.steps.length, 3)

    await assert.rejects(applyRevert(store, revert, [project]), (error: unknown) => {
      assert.ok(error instanceof RevertError)
      assert.match(error.message, /blocker\/sub\.txt/)
      assert.deepEqual(error.damaged, [])
      return true
    })
    assert.deepEqual(snapshot(project), before)
  })

  test("a rollback also brings back a directory that the failed revert removed", async () => {
    put(at("a", "created.txt"), "created")
    put(at("blocker"), "file")
    const before = snapshot(project)
    const revert = await plan(
      await changeTo(at("a", "created.txt"), null, "created"),
      await changeTo(at("blocker/sub.txt"), "sub", null),
    )
    await assert.rejects(applyRevert(store, revert, [project]), RevertError)
    assert.equal(readFileSync(at("a", "created.txt"), "utf8"), "created")
    assert.deepEqual(snapshot(project), before)
  })

  test("an empty plan does nothing", async () => {
    assert.deepEqual(await applyRevert(store, { steps: [], skipped: [] }, [project]), [])
  })
})

describe("revertChanges", () => {
  test("it puts the files back in the reverse order and reports no failure", async () => {
    put(at("a.txt"), "new")
    const failed = await revertChanges(store, [await changeTo(at("a.txt"), "old", "new")], [project])
    assert.deepEqual(failed, [])
    assert.equal(readFileSync(at("a.txt"), "utf8"), "old")
  })

  test("it continues after a failure and returns the files that it could not put back", async () => {
    put(at("blocker"), "file")
    put(at("a.txt"), "new")
    const failed = await revertChanges(
      store,
      [await changeTo(at("a.txt"), "old", "new"), await changeTo(at("blocker/sub.txt"), "sub", null)],
      [project],
    )
    assert.deepEqual(failed, [at("blocker/sub.txt")])
    assert.equal(readFileSync(at("a.txt"), "utf8"), "old")
  })
})
