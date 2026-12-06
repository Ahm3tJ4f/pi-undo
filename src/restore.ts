import { lstat, readdir } from "node:fs/promises"
import path from "node:path"
import { LIMITS } from "./config.ts"
import { captureFile, deleteFile, removeEmptyParents, UnsavedFileError, writeFileState } from "./files.ts"
import type { Store } from "./store.ts"
import { type FileChange, type FileState, sameState } from "./types.ts"

/** One file that a revert writes or deletes. */
export interface RevertStep {
  path: string
  /** The state of the file now. It is saved, so that the revert itself can be reverted. */
  current: FileState
  /** The state that the revert gives the file. */
  target: FileState
  /** True when the file is not in the state that the change left it in: something changed it later. */
  changedLater: boolean
}

/** A file that a revert leaves alone. */
export interface SkippedFile {
  path: string
  /** Why, as the end of a sentence about the file. */
  reason: string
}

export interface RevertPlan {
  steps: RevertStep[]
  skipped: SkippedFile[]
}

/** A revert that failed. The files that it wrote before the failure are back in their old state. */
export class RevertError extends Error {
  /** Files that could not be put back after the failure. */
  readonly damaged: string[]

  constructor(message: string, damaged: string[]) {
    super(message)
    this.name = "RevertError"
    this.damaged = damaged
  }
}

/**
 * Plans how to put each changed file back into its `before` state. A file
 * that is in that state already needs no step. The current content of each
 * file is saved, so that the revert can be reverted.
 */
export async function planRevert(store: Store, changes: readonly FileChange[]): Promise<RevertPlan> {
  const plan: RevertPlan = { steps: [], skipped: [] }
  const behindDirectory: FileChange[] = []
  for (const change of changes) {
    let current: FileState
    try {
      current = await captureFile(store.blobs, change.path, LIMITS.maxFileBytes)
    } catch (error) {
      if (!(error instanceof UnsavedFileError)) throw error
      if (await isDirectory(change.path)) behindDirectory.push(change)
      else plan.skipped.push({ path: change.path, reason: `${error.reason} now` })
      continue
    }
    if (sameState(current, change.before)) continue
    if (change.before && !(await store.has(change.before.blob))) {
      plan.skipped.push({ path: change.path, reason: "has no saved content any more" })
      continue
    }
    plan.steps.push({
      path: change.path,
      current,
      target: change.before,
      changedLater: !sameState(current, change.after),
    })
  }
  await planFilesBehindDirectories(store, plan, behindDirectory)
  return plan
}

/**
 * Plans the files that have a directory in their place now. Such a file can
 * come back when the plan deletes every file of the directory: then the
 * directory goes away.
 */
async function planFilesBehindDirectories(
  store: Store,
  plan: RevertPlan,
  changes: readonly FileChange[],
): Promise<void> {
  const deleted = new Set(plan.steps.filter((step) => step.target === null).map((step) => step.path))
  for (const change of changes) {
    // The file did not exist before. The directory is not the file, so it stays.
    if (change.before === null) continue
    if (!(await store.has(change.before.blob))) {
      plan.skipped.push({ path: change.path, reason: "has no saved content any more" })
    } else if (await becomesEmpty(change.path, deleted, true)) {
      plan.steps.push({ path: change.path, current: null, target: change.before, changedLater: change.after !== null })
    } else {
      plan.skipped.push({ path: change.path, reason: "is a directory now" })
    }
  }
}

async function isDirectory(file: string): Promise<boolean> {
  const stats = await lstat(file).catch(() => undefined)
  return stats?.isDirectory() === true
}

/**
 * Returns true when the directory has no files left after the files in
 * `deleted` are gone. An empty directory inside it stays, so it counts as content.
 */
async function becomesEmpty(directory: string, deleted: ReadonlySet<string>, isTop: boolean): Promise<boolean> {
  const entries = await readdir(directory, { withFileTypes: true })
  if (entries.length === 0) return isTop
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name)
    const goesAway = entry.isDirectory() ? await becomesEmpty(entryPath, deleted, false) : deleted.has(entryPath)
    if (!goesAway) return false
  }
  return true
}

/**
 * Does the steps of the plan. When a step fails, the steps before it are
 * reverted and a `RevertError` is thrown.
 *
 * @param keptDirectories Directories that stay when they become empty. Empty directories below them are removed.
 * @returns What changed. Reverting these changes brings the files back.
 */
export async function applyRevert(
  store: Store,
  plan: RevertPlan,
  keptDirectories: readonly string[],
  keepMadeBefore = 0,
): Promise<FileChange[]> {
  // Deletions come first: a file to delete can be in the place of a directory that a later step needs.
  const ordered = [...plan.steps].sort((left, right) => Number(left.target !== null) - Number(right.target !== null))
  const applied: FileChange[] = []
  for (const step of ordered) {
    try {
      await setFileState(store, step.path, step.target, keptDirectories, keepMadeBefore)
      applied.push({ path: step.path, before: step.current, after: step.target })
    } catch (error) {
      const damaged = await revertChanges(store, applied, keptDirectories, keepMadeBefore)
      const reason = error instanceof Error ? error.message : String(error)
      throw new RevertError(`${step.path}: ${reason}`, damaged)
    }
  }
  return applied
}

/**
 * Puts each file back into its `before` state, in reverse order.
 * It continues after a failure and returns the files that it could not put back.
 */
export async function revertChanges(
  store: Store,
  changes: readonly FileChange[],
  keptDirectories: readonly string[],
  keepMadeBefore = 0,
): Promise<string[]> {
  const failed: string[] = []
  for (const change of changes.toReversed()) {
    try {
      await setFileState(store, change.path, change.before, keptDirectories, keepMadeBefore)
    } catch {
      failed.push(change.path)
    }
  }
  return failed
}

async function setFileState(
  store: Store,
  file: string,
  state: FileState,
  keptDirectories: readonly string[],
  keepMadeBefore: number,
): Promise<void> {
  if (state === null) {
    await deleteFile(file)
    await removeEmptyParents(file, keptDirectories, keepMadeBefore)
    return
  }
  const content = await store.read(state.blob)
  if (!content) throw new Error("its saved content is not available")
  await writeFileState(file, state, content)
}
