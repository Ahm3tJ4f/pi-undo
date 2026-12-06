import { randomBytes } from "node:crypto"
import type { Dirent } from "node:fs"
import { copyFile, readdir, readFile, rm, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { isMissing } from "./files.ts"
import { git, splitNul } from "./git.ts"
import { RootFinder } from "./roots.ts"
import type { Store } from "./store.ts"

/**
 * Removes the data that nothing uses any more:
 *
 * - private indexes of sessions that ended,
 * - directory trees that no session scanned for a long time,
 * - saved objects that are old and that no tree refers to,
 * - inbox files and stores of the old pi-undo version that are old,
 * - a large error log.
 *
 * Objects have a protected set. A session that runs for a long time keeps
 * its baseline in an index. The index refers to objects that the session
 * did not touch for a long time, and the session can still need them for
 * the next scan. So an object that an index of a tree refers to is never
 * removed, however old it is. When the protected set cannot be found, no
 * object is removed.
 *
 * Each step is best effort. A failure stops neither the other steps nor the other items.
 */

export interface CleanupOptions {
  /** The number of days that pi-undo keeps data that nothing uses. */
  retentionDays: number
  /** The current time in milliseconds. Tests set it. Default: `Date.now()`. */
  now?: number
}

export interface CleanupReport {
  removedObjects: number
  removedRoots: number
  removedIndexes: number
  removedInboxes: number
  removedLegacyStores: number
}

const DAY_MS = 86_400_000
const CLEANUP_INTERVAL_MS = DAY_MS
const TEMPORARY_OBJECT_MAX_AGE_MS = DAY_MS
const ERROR_LOG_MAX_BYTES = 1024 * 1024
const STAT_BATCH = 64

const STAMP_FILE = "cleanup-stamp"
const ERROR_LOG_FILE = "errors.log"
const SHARED_INDEX_FILE = "index"
const ROOT_PATH_FILE = "root"
/** A private index, or a leftover of one: `index.<pid>.<instance id>`, with or without a suffix. */
const PRIVATE_INDEX_NAME = /^index\.(\d+)\./
/** A private index itself: `index.<pid>.<instance id>`. */
const PRIVATE_INDEX_FILE_NAME = /^index\.\d+\.\w+$/
/** The name of the index copy that step 3 makes. It does not match `PRIVATE_INDEX_NAME`. */
const INDEX_COPY_PREFIX = "protect-copy."
const OBJECT_DIRECTORY_NAME = /^[0-9a-f]{2}$/
const OBJECT_FILE_NAME = /^[0-9a-f]{38}$/
const TEMPORARY_OBJECT_PREFIX = "tmp_obj_"
/** The entries of an old-version store that its sessions write to when they use it. */
const LEGACY_USE_ENTRIES = ["index", "meta.json", "HEAD", "objects", "refs"]

/** Runs `cleanup` when the last run was more than 24 hours ago. Never throws. Returns true when it ran. */
export async function cleanupIfDue(store: Store, options: CleanupOptions): Promise<boolean> {
  try {
    const now = options.now ?? Date.now()
    const stamp = path.join(store.dir, STAMP_FILE)
    const lastRun = await modifiedAt(stamp)
    if (lastRun !== undefined && now - lastRun <= CLEANUP_INTERVAL_MS) return false
    // The stamp comes first: other pi processes that start now see it and do not run.
    await writeStamp(stamp, now)
    await cleanup(store, options)
    return true
  } catch {
    return false
  }
}

/** Removes data that nothing uses any more. Never throws. */
export async function cleanup(store: Store, options: CleanupOptions): Promise<CleanupReport> {
  const now = options.now ?? Date.now()
  const retentionMs = options.retentionDays * DAY_MS

  const removedIndexes = await attempt(() => removeStalePrivateIndexes(store, now, retentionMs), 0)
  const removedRoots = await attempt(() => removeUnusedRoots(store, now, retentionMs), 0)
  const protectedIds = await attempt(() => findProtectedObjects(store), undefined)
  const removedObjects = protectedIds
    ? await attempt(() => removeOldObjects(store, protectedIds, now, retentionMs), 0)
    : 0
  const removedInboxes = await attempt(() => removeOldInboxes(store, now, retentionMs), 0)
  const removedLegacyStores = await attempt(() => removeUnusedLegacyStores(store, now, retentionMs), 0)
  await attempt(() => removeLargeErrorLog(store), undefined)

  return { removedObjects, removedRoots, removedIndexes, removedInboxes, removedLegacyStores }
}

/**
 * Step 1: removes private indexes of processes that ended. A process id can
 * get a new owner, so an index that nothing wrote for the retention time goes too.
 */
async function removeStalePrivateIndexes(store: Store, now: number, retentionMs: number): Promise<number> {
  let removed = 0
  for (const rootDir of await listRootDirs(store)) {
    for (const entry of await listEntries(rootDir)) {
      const pid = privateIndexPid(entry.name)
      if (pid === undefined) continue
      const file = path.join(rootDir, entry.name)
      const mtimeMs = await modifiedAt(file)
      if (mtimeMs === undefined) continue
      if (isProcessAlive(pid) && !isOlderThan(mtimeMs, now, retentionMs)) continue
      if (await removeFile(file)) removed += 1
    }
  }
  return removed
}

/** Step 2: removes the trees that no session scanned for the retention time. Live private indexes keep a tree. */
async function removeUnusedRoots(store: Store, now: number, retentionMs: number): Promise<number> {
  let removed = 0
  for (const rootDir of await listRootDirs(store)) {
    // A tree that a session just started to scan has no shared index yet. Its directory is new.
    const lastUse = (await modifiedAt(path.join(rootDir, SHARED_INDEX_FILE))) ?? (await modifiedAt(rootDir))
    const isUnused = lastUse === undefined || isOlderThan(lastUse, now, retentionMs)
    if (!isUnused || (await hasPrivateIndex(rootDir))) continue
    if (await removeTree(rootDir)) removed += 1
  }
  return removed
}

/**
 * Step 3: returns the ids of all objects that an index of a tree refers to:
 * the shared index, and the private indexes of the sessions that run.
 * Returns `undefined` when git cannot read one of the indexes. Then the set
 * is not complete, and it is not safe to remove objects.
 */
async function findProtectedObjects(store: Store): Promise<Set<string> | undefined> {
  const finder = new RootFinder([])
  const protectedIds = new Set<string>()
  for (const rootDir of await listRootDirs(store)) {
    const objectsDir = await userObjectsDir(rootDir, finder)
    for (const entry of await listEntries(rootDir)) {
      if (!isIndexFile(entry.name)) continue
      const ids = await objectsOfIndex(store, path.join(rootDir, entry.name), objectsDir)
      if (!ids) return undefined
      for (const id of ids) protectedIds.add(id)
    }
  }
  return protectedIds
}

/** The shared index or a private index. Their lock files and other leftovers are not indexes. */
function isIndexFile(name: string): boolean {
  return name === SHARED_INDEX_FILE || PRIVATE_INDEX_FILE_NAME.test(name)
}

/** Step 4: removes loose objects that are old and not protected, and old temporary files. */
async function removeOldObjects(
  store: Store,
  protectedIds: ReadonlySet<string>,
  now: number,
  retentionMs: number,
): Promise<number> {
  const objectsDir = path.join(store.dir, "objects.git", "objects")
  let removed = 0
  for (const directory of await listEntries(objectsDir)) {
    if (!directory.isDirectory() || !OBJECT_DIRECTORY_NAME.test(directory.name)) continue
    const candidates = await findObjectCandidates(path.join(objectsDir, directory.name), directory.name, protectedIds)
    for (let start = 0; start < candidates.length; start += STAT_BATCH) {
      const batch = candidates.slice(start, start + STAT_BATCH)
      const results = await Promise.all(
        batch.map((candidate) => removeFileIfOlder(candidate.file, now, candidate.maxAgeMs(retentionMs))),
      )
      removed += results.filter(Boolean).length
    }
  }
  return removed
}

/** Step 5: removes inbox files that are old. */
async function removeOldInboxes(store: Store, now: number, retentionMs: number): Promise<number> {
  const inboxDir = path.join(store.dir, "inbox")
  let removed = 0
  for (const entry of await listEntries(inboxDir)) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue
    if (await removeFileIfOlder(path.join(inboxDir, entry.name), now, retentionMs)) removed += 1
  }
  return removed
}

/** Step 6: removes stores of the old pi-undo version that nothing used for the retention time. */
async function removeUnusedLegacyStores(store: Store, now: number, retentionMs: number): Promise<number> {
  const snapshotsDir = path.join(store.dir, "snapshots")
  let removed = 0
  for (const entry of await listEntries(snapshotsDir)) {
    if (!entry.isDirectory()) continue
    const legacyDir = path.join(snapshotsDir, entry.name)
    const lastUse = await legacyLastUse(legacyDir)
    if (lastUse === undefined || !isOlderThan(lastUse, now, retentionMs)) continue
    if (await removeTree(legacyDir)) removed += 1
  }
  // This fails when the directory is not empty, and that is intended.
  await rmdir(snapshotsDir).catch(() => undefined)
  return removed
}

/** Step 7: deletes the error log when it is large. */
async function removeLargeErrorLog(store: Store): Promise<void> {
  const file = path.join(store.dir, ERROR_LOG_FILE)
  const stats = await stat(file).catch(() => undefined)
  if (stats && stats.size > ERROR_LOG_MAX_BYTES) await removeFile(file)
}

/**
 * Returns the ids of the objects that the index refers to, including the
 * trees that git writes for it. An index that is gone refers to nothing.
 * Returns `undefined` when git cannot read the index.
 */
async function objectsOfIndex(
  store: Store,
  indexFile: string,
  userObjects: string | undefined,
): Promise<string[] | undefined> {
  // A copy, because git can write to the index file that it reads.
  const directory = path.dirname(indexFile)
  const indexCopy = path.join(directory, `${INDEX_COPY_PREFIX}${randomBytes(4).toString("hex")}`)
  try {
    await copyFile(indexFile, indexCopy)
  } catch (error) {
    return isMissing(error) ? [] : undefined
  }
  try {
    const env = store.gitEnv({
      GIT_INDEX_FILE: indexCopy,
      ...(userObjects ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: userObjects } : {}),
    })
    const written = await git(["write-tree", "--missing-ok"], { cwd: directory, env })
    const tree = written.toString("utf8").trim()
    const listing = await git(["ls-tree", "-r", "-t", "-z", tree], { cwd: directory, env })
    return [tree, ...splitNul(listing).flatMap(objectIdOfTreeRow)]
  } catch {
    return undefined
  } finally {
    await removeFile(indexCopy)
  }
}

/** The object directory of the user's repository for a tree, when the tree is a git working tree. */
async function userObjectsDir(rootDir: string, finder: RootFinder): Promise<string | undefined> {
  try {
    const treePath = (await readFile(path.join(rootDir, ROOT_PATH_FILE), "utf8")).replace(/\n$/, "")
    if (!path.isAbsolute(treePath)) return undefined
    return (await finder.gitRootOf(treePath))?.repository?.objectsDir
  } catch {
    return undefined
  }
}

/** Reads the id from a row of `git ls-tree -z`: `<mode> <type> <id>\t<path>`. */
function objectIdOfTreeRow(row: string): string[] {
  const [, , id] = row.slice(0, row.indexOf("\t")).split(" ")
  return id ? [id] : []
}

interface ObjectCandidate {
  file: string
  /** The age after which the file is removed. */
  maxAgeMs: (retentionMs: number) => number
}

/** Lists the files in one object directory that cleanup can remove: unprotected objects and temporary files. */
async function findObjectCandidates(
  directory: string,
  prefix: string,
  protectedIds: ReadonlySet<string>,
): Promise<ObjectCandidate[]> {
  const candidates: ObjectCandidate[] = []
  for (const entry of await listEntries(directory)) {
    if (!entry.isFile()) continue
    const file = path.join(directory, entry.name)
    if (entry.name.startsWith(TEMPORARY_OBJECT_PREFIX)) {
      candidates.push({ file, maxAgeMs: () => TEMPORARY_OBJECT_MAX_AGE_MS })
    } else if (OBJECT_FILE_NAME.test(entry.name) && !protectedIds.has(prefix + entry.name)) {
      candidates.push({ file, maxAgeMs: (retentionMs) => retentionMs })
    }
  }
  return candidates
}

/** The newest time that someone used an old-version store, or `undefined` when nothing can be read. */
async function legacyLastUse(legacyDir: string): Promise<number | undefined> {
  const times = await Promise.all(
    [legacyDir, ...LEGACY_USE_ENTRIES.map((name) => path.join(legacyDir, name))].map(modifiedAt),
  )
  const known = times.filter((time): time is number => time !== undefined)
  return known.length > 0 ? Math.max(...known) : undefined
}

/** The process id in the name of a private index file, or `undefined` for any other file. */
function privateIndexPid(name: string): number | undefined {
  const match = PRIVATE_INDEX_NAME.exec(name)
  return match?.[1] === undefined ? undefined : Number(match[1])
}

/** Reports whether a process with this id runs. A process of another user counts as alive. */
function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function hasPrivateIndex(rootDir: string): Promise<boolean> {
  return (await listEntries(rootDir)).some((entry) => privateIndexPid(entry.name) !== undefined)
}

/** The directories of all trees, as absolute paths. */
async function listRootDirs(store: Store): Promise<string[]> {
  const rootsDir = path.join(store.dir, "roots")
  const entries = await listEntries(rootsDir)
  return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(rootsDir, entry.name))
}

/** Writes an empty stamp file with `now` as its time. It fails when the data directory does not exist. */
async function writeStamp(stamp: string, now: number): Promise<void> {
  await writeFile(stamp, "")
  await utimes(stamp, now / 1000, now / 1000)
}

function isOlderThan(mtimeMs: number, now: number, ageMs: number): boolean {
  return now - mtimeMs > ageMs
}

/** The modification time of a file in milliseconds, or `undefined` when the file cannot be read. */
async function modifiedAt(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs
  } catch {
    return undefined
  }
}

/** The entries of a directory. A directory that cannot be read has none. */
async function listEntries(directory: string): Promise<Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true })
  } catch {
    return []
  }
}

/** Removes the file when it is older than `maxAgeMs`. Returns true when it removed the file. */
async function removeFileIfOlder(file: string, now: number, maxAgeMs: number): Promise<boolean> {
  const mtimeMs = await modifiedAt(file)
  if (mtimeMs === undefined || !isOlderThan(mtimeMs, now, maxAgeMs)) return false
  return removeFile(file)
}

/** Returns true when it removed the file. */
async function removeFile(file: string): Promise<boolean> {
  try {
    await unlink(file)
    return true
  } catch {
    return false
  }
}

/** Returns true when it removed the directory. */
async function removeTree(directory: string): Promise<boolean> {
  try {
    await rm(directory, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/** Runs a cleanup step. A step that fails gives the fallback value. */
async function attempt<Result>(step: () => Promise<Result>, fallback: Result): Promise<Result> {
  try {
    return await step()
  } catch {
    return fallback
  }
}
