import { createHash } from "node:crypto"
import { access, constants, copyFile, lstat, mkdir, rename, stat, unlink, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { LIMITS } from "./config.ts"
import { isInside, isMissing } from "./files.ts"
import { GIT_TIMED_OUT, GitError, git, splitNul, userGitEnv } from "./git.ts"
import { Mutex } from "./mutex.ts"
import type { Root } from "./roots.ts"
import type { Store } from "./store.ts"
import type { FileChange, FileMode, FileState } from "./types.ts"

/** What a scan found: the files that changed since the scan before it. */
export interface ScanResult {
  changes: FileChange[]
  /** Files that changed but that the scan did not save: too large, or not readable. Absolute paths. */
  unsaved: string[]
  /** False when the scan had to start again and cannot tell what changed. */
  complete: boolean
}

/** The paths that differ from the index, relative to the root. */
interface DirtyPaths {
  /** Files in the index that changed or are gone. */
  known: string[]
  /** Files that are not in the index. */
  unknown: string[]
  /** Git repositories inside the tree, as absolute paths. */
  nestedRepositories: string[]
  /** Changes when the exclude file of the user's repository changes. */
  excludeFileSignature: string
}

interface Selection {
  /** Paths to update in the index. Their content is saved. */
  paths: string[]
  /** Paths to update in the index without saving their content. */
  hashOnly: string[]
  /** Files that the scan does not save, with a signature that changes when the file changes. */
  skipped: Map<string, string>
  /** The times of the files that are not in the index, by path. */
  newFileTimes: Map<string, FileTimes>
}

/** Times of a file in milliseconds, by the clock of the file system. */
interface FileTimes {
  /** The last change of the content or of the attributes. */
  changedAt: number
  /** The time when the file was made. 0 when the file system does not record it. */
  bornAt: number
}

const NOTHING: ScanResult = { changes: [], unsaved: [], complete: true }
const LIST_TIMEOUT_MS = 10_000
const SAVE_TIMEOUT_MS = 120_000
/** A tree whose scan timed out is not scanned again for this time. */
const SLOW_TREE_PAUSE_MS = 24 * 60 * 60 * 1000
const STAT_BATCH = 64
/** A scan that fails is tried again one time. git can fail when a file changes while git reads it. */
const SCAN_ATTEMPTS = 2
/** After this number of failed scans in a row, the tree is not scanned any more. */
const MAX_FAILED_SCANS = 3
/** File times can be late or rounded. A comparison with a file time allows this difference. */
export const FILE_TIME_TOLERANCE_MS = 2_000
const GITLINK_MODE = "160000"
const ABSENT_MODE = "000000"
const MIB = 1024 * 1024
/** The tag that `git ls-files -v` gives an index entry without special flags. */
const PLAIN_ENTRY_TAG = "H"
/** `<tag> <mode> <blob> <stage>`, a tab, then the path: one line of `git ls-files -v -s`. */
const INDEX_ENTRY = /^(\S) (\d{6}) ([0-9a-f]+) (\d)\t([\s\S]+)$/
/** The git attributes that make git store a file in another form than the file on disk has. */
const CONVERSION_ATTRIBUTES = new Set(["text", "crlf", "eol", "filter", "ident", "working-tree-encoding"])

/**
 * The last known state of one directory tree.
 *
 * A baseline is a private git index for the tree. A scan compares the tree
 * with the index, saves the content of the files that changed, and updates
 * the index. The difference between two scans is the set of files that
 * changed in that time, with their content before and after.
 *
 * In a git working tree, the index starts as a copy of the user's index and
 * reads unchanged files from the user's repository. Thus only files that the
 * user's repository does not have use space in the store. The user's
 * repository is never written.
 *
 * The index always holds the bytes of the files on disk. The user's index
 * holds what git stores, and for some files that is another form: git can
 * change line endings and run filters (Git LFS, git-crypt). The first scan
 * reads such files again, see `distrustConvertedEntries`.
 *
 * Each session has its own index, so two sessions in one tree do not hide
 * changes from each other. A shared copy gives a new session a fast start.
 */
export class Baseline {
  /** The reason why this tree is not scanned any more, if there is one. */
  disabledReason: string | undefined
  /** Git repositories inside this tree, as absolute paths. A scan does not look into them. */
  nestedRepositories: string[] = []

  readonly root: Root
  private readonly store: Store
  private readonly directory: string
  private readonly indexFile: string
  private readonly sharedIndexFile: string
  private readonly slowMarkerFile: string
  private readonly env: NodeJS.ProcessEnv
  private readonly skippedPathspecs: string[]
  private readonly queue = new Mutex()
  /** The git tree of the last scan. `undefined` before the first scan. */
  private tree: string | undefined
  private skipped = new Map<string, string>()
  /** False after git could not use a copy of the user's index. */
  private trustUserIndex = true
  /** True when the index has updates that `tree` does not have: a scan failed after it updated the index. */
  private indexAhead = false
  /** True when the index of an older scan is gone, until a scan finishes. */
  private indexLost = false
  /** The time when the last finished scan began. The changes that it found happened before this time. */
  private scannedAt = 0
  private excludeFileSignature = ""
  private failedScans = 0
  /**
   * The index entries that come from the user's repository and that the
   * first scan reads again. The user's repository can restore these files,
   * so the scan saves only the small ones. `"all"` stands for every entry.
   */
  private unverified: ReadonlySet<string> | "all" = new Set()

  /**
   * @param instanceId Identifies the session. It is part of the name of the private index.
   * @param skippedDirs Directories that scans never read, for example the store itself.
   */
  constructor(store: Store, root: Root, instanceId: string, skippedDirs: readonly string[]) {
    this.store = store
    this.root = root
    this.directory = path.join(store.dir, "roots", createHash("sha1").update(root.dir).digest("hex").slice(0, 16))
    this.sharedIndexFile = path.join(this.directory, "index")
    this.indexFile = `${this.sharedIndexFile}.${process.pid}.${instanceId}`
    this.slowMarkerFile = path.join(this.directory, "slow")
    this.env = store.gitEnv({
      GIT_WORK_TREE: root.dir,
      GIT_INDEX_FILE: this.indexFile,
      ...(root.repository ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: root.repository.objectsDir } : {}),
    })
    this.skippedPathspecs = skippedDirs
      .filter((directory) => isInside(root.dir, directory))
      .map((directory) => `:(exclude)${path.relative(root.dir, directory).split(path.sep).join("/")}`)
  }

  /** Brings the baseline up to date. Changes that it finds are not reported. */
  async sync(): Promise<void> {
    await this.queue.run(() => this.scan(false))
  }

  /** Brings the baseline up to date and returns the changes since the last scan. */
  collect(): Promise<ScanResult> {
    return this.queue.run(() => this.scan(true))
  }

  /** Gives the index to future sessions and removes this session's copy. */
  async close(): Promise<void> {
    await this.queue.run(async () => {
      if (this.tree) await this.share()
      await unlink(this.indexFile).catch(() => undefined)
    })
  }

  private async scan(report: boolean): Promise<ScanResult> {
    if (this.disabledReason) return NOTHING
    for (let attempt = 1; attempt <= SCAN_ATTEMPTS; attempt += 1) {
      try {
        const result = await this.scanOnce(report)
        this.failedScans = 0
        return result
      } catch (error) {
        if (error instanceof ScanLimitError) {
          this.disabledReason = error.message
          return NOTHING
        }
        if (error instanceof GitError && error.code === GIT_TIMED_OUT) {
          this.disabledReason = "a scan of it takes too long"
          await writeFile(this.slowMarkerFile, "").catch(() => undefined)
          return NOTHING
        }
        // A git process that crashed leaves the lock of the index behind. No other process uses this index.
        await unlink(`${this.indexFile}.lock`).catch(() => undefined)
      }
    }
    // The index is damaged, or git cannot use the copy of the user's index. Start again from the HEAD commit.
    try {
      await this.discardIndexes()
      this.trustUserIndex = false
      await this.scanOnce(false)
      this.failedScans = 0
    } catch (error) {
      await this.discardIndexes()
      this.failedScans += 1
      if (this.failedScans >= MAX_FAILED_SCANS) {
        this.disabledReason = `git cannot scan it (${error instanceof Error ? error.message : String(error)})`
      }
    }
    return { ...NOTHING, complete: !report }
  }

  /**
   * Scans the tree one time. The state of the baseline changes only when the
   * scan succeeds, so a failed scan can be tried again.
   */
  private async scanOnce(report: boolean): Promise<ScanResult> {
    const startedAt = Date.now()
    await this.prepareIndex()
    const dirty = await this.findDirtyPaths()
    const selection = await this.select(dirty)
    if (selection.paths.length > 0) await this.updateIndex(selection.paths, true)
    if (selection.hashOnly.length > 0) await this.updateIndex(selection.hashOnly, false)

    const previousTree = this.tree
    const tree = !previousTree || this.indexAhead ? await this.writeTree() : previousTree
    let result = NOTHING
    if (!previousTree) {
      // Without an older tree there is nothing to compare with. That is a loss when the index of an older scan is gone.
      result = { ...NOTHING, complete: !(report && this.indexLost) }
    } else if (report) {
      const changes = previousTree === tree ? [] : await this.diffTrees(previousTree, tree)
      const revealed = this.separateRevealedFiles(changes, dirty, selection.newFileTimes)
      const unsaved = [...this.changedSkippedFiles(selection.skipped), ...revealed.unsaved]
      result = await this.keepSavedOnly(revealed.changes, unsaved)
    }

    this.tree = tree
    this.indexAhead = false
    this.indexLost = false
    this.skipped = selection.skipped
    this.unverified = new Set()
    this.nestedRepositories = dirty.nestedRepositories
    this.excludeFileSignature = dirty.excludeFileSignature
    this.scannedAt = startedAt
    if (!previousTree) await this.share()
    return result
  }

  /**
   * Separates the files that a scan sees for the first time, but that were
   * there before.
   *
   * A file can come into view without a change: a line leaves a `.gitignore`
   * file, the exclude file of the repository changes, or a nested repository
   * goes away. The scan before did not see the file, so it looks new, and an
   * undo would delete it. In such places, a file that did not change since
   * the last scan is not a change. A file that existed and changed is a
   * change without its content before, so it is unsaved.
   */
  private separateRevealedFiles(
    changes: FileChange[],
    dirty: DirtyPaths,
    newFileTimes: ReadonlyMap<string, FileTimes>,
  ): { changes: FileChange[]; unsaved: string[] } {
    const places = this.placesWithNewVisibility(changes, dirty)
    if (places.length === 0) return { changes, unsaved: [] }
    const lastScan = this.scannedAt - FILE_TIME_TOLERANCE_MS
    const kept: FileChange[] = []
    const unsaved: string[] = []
    for (const change of changes) {
      const relative = toGitPath(path.relative(this.root.dir, change.path))
      const times = newFileTimes.get(relative)
      const inPlace = places.some((place) => place === "" || relative.startsWith(`${place}/`))
      if (change.before !== null || !times || !inPlace) kept.push(change)
      else if (times.changedAt < lastScan) continue
      else if (times.bornAt > lastScan) kept.push(change)
      else unsaved.push(relative)
    }
    return { changes: kept, unsaved }
  }

  /** The directories where files can be in view now that the last scan did not see. Relative paths. "" is the root. */
  private placesWithNewVisibility(changes: readonly FileChange[], dirty: DirtyPaths): string[] {
    if (dirty.excludeFileSignature !== this.excludeFileSignature) return [""]
    const ignoreFiles = changes
      .filter((change) => path.basename(change.path) === ".gitignore")
      .map((change) => path.dirname(change.path))
    const goneRepositories = this.nestedRepositories.filter(
      (directory) => !dirty.nestedRepositories.includes(directory),
    )
    return [...ignoreFiles, ...goneRepositories].map((directory) => toGitPath(path.relative(this.root.dir, directory)))
  }

  /** Makes sure that the private index exists. */
  private async prepareIndex(): Promise<void> {
    if (await isReadable(this.indexFile)) return
    if (this.tree !== undefined) this.indexLost = true
    this.tree = undefined
    this.skipped = new Map()
    this.unverified = new Set()
    if (await isYoungerThan(this.slowMarkerFile, SLOW_TREE_PAUSE_MS)) {
      throw new ScanLimitError("a scan of it takes too long")
    }
    await this.store.ensure()
    await mkdir(this.directory, { recursive: true })
    await writeFile(path.join(this.directory, "root"), `${this.root.dir}\n`)
    await this.createIndex()
  }

  /**
   * Creates the private index from the best start that is available: the
   * index that sessions share, then the user's index, then the HEAD commit.
   * The nearer the start is to the files on disk, the less the first scan
   * has to save. Without a start, the first scan saves all files.
   */
  private async createIndex(): Promise<void> {
    if (await copyIndex(this.sharedIndexFile, this.indexFile)) return
    const repository = this.root.repository
    if (!repository) return
    if (this.trustUserIndex && (await copyIndex(repository.indexFile, this.indexFile))) {
      await this.distrustConvertedEntries()
      return
    }
    try {
      const headTree = await git(["rev-parse", "--verify", "--quiet", "HEAD^{tree}"], {
        cwd: this.root.dir,
        env: userGitEnv(),
      })
      await this.git(["read-tree", headTree.toString("utf8").trim()])
      // These entries have no file times, so the first scan reads every file.
      this.unverified = "all"
    } catch {
      // The repository has no commit. The index starts empty.
      await unlink(this.indexFile).catch(() => undefined)
    }
  }

  /**
   * Makes the first scan read again the files that git can store in another
   * form than they have on disk.
   *
   * An entry of the user's index says: this file has this content, and it
   * did not change since this time. For most files the content is the
   * bytes on disk, and the scan can trust the entry without reading the
   * file. It cannot when git converts the file: then the content is the
   * converted form, and an undo with it writes the wrong bytes. Entries
   * that hide changes from git (assume-unchanged, skip-worktree) are not
   * safe either. Such entries lose their file times here, and the first
   * scan reads the files.
   */
  private async distrustConvertedEntries(): Promise<void> {
    const [listing, dirtyListing] = await Promise.all([
      this.git(["ls-files", "-v", "-s", "-z"], { timeoutMs: LIST_TIMEOUT_MS }),
      this.git(["diff-files", "--name-only", "-z"], { timeoutMs: LIST_TIMEOUT_MS }),
    ])
    // A file that differs from its entry is read by the first scan anyway, and that scan saves it.
    const dirty = new Set(splitNul(dirtyListing))
    const entries = splitNul(listing)
      .map((line) => INDEX_ENTRY.exec(line))
      .flatMap((match) => (match ? [{ tag: match[1], mode: match[2], path: match[5] as string, line: match[0] }] : []))
      .filter((entry) => entry.mode !== GITLINK_MODE && !dirty.has(entry.path))
    const converted = await this.convertedPaths(entries.map((entry) => entry.path))
    const distrusted = entries.filter((entry) => entry.tag !== PLAIN_ENTRY_TAG || converted.has(entry.path))
    if (distrusted.length === 0) return

    // An entry that git reads from this input has no file times and no flags.
    await this.git(["update-index", "-z", "--index-info"], {
      input: distrusted.map((entry) => `${entry.line.slice(2)}\0`).join(""),
      timeoutMs: SAVE_TIMEOUT_MS,
    })
    this.unverified = new Set(distrusted.map((entry) => entry.path))
  }

  /** Returns the paths that git can store in another form than the file on disk has. */
  private async convertedPaths(paths: readonly string[]): Promise<{ has(path: string): boolean }> {
    const everyPath = { has: () => true }
    if (paths.length === 0) return new Set<string>()
    const userGit = { cwd: this.root.dir, env: userGitEnv(), timeoutMs: LIST_TIMEOUT_MS }
    try {
      // Exit code 1: the setting does not exist.
      const lineEndings = await git(["config", "--get", "core.autocrlf"], { ...userGit, okCodes: [0, 1] })
      if (!["", "false", "no", "off", "0"].includes(lineEndings.toString("utf8").trim().toLowerCase())) return everyPath

      // The output has the path, the attribute and its value for each attribute that a path has.
      const output = await git(["check-attr", "-z", "-a", "--stdin"], { ...userGit, input: `${paths.join("\0")}\0` })
      const fields = splitNul(output)
      const converted = new Set<string>()
      for (let index = 0; index + 2 < fields.length; index += 3) {
        const isConversion = CONVERSION_ATTRIBUTES.has(fields[index + 1] as string) && fields[index + 2] !== "unset"
        if (isConversion) converted.add(fields[index] as string)
      }
      return converted
    } catch {
      return everyPath
    }
  }

  private async findDirtyPaths(): Promise<DirtyPaths> {
    const excludeFile = this.root.repository?.excludeFile
    const excludeFileStats = excludeFile ? await stat(excludeFile).catch(() => undefined) : undefined
    const repositoryExcludes =
      excludeFile && excludeFileStats && (await isReadable(excludeFile)) ? [`--exclude-from=${excludeFile}`] : []
    const [known, unknown] = await Promise.all([
      this.git(["diff-files", "--name-only", "-z", "--", ".", ...this.skippedPathspecs], {
        timeoutMs: LIST_TIMEOUT_MS,
      }),
      this.git(
        [
          "ls-files",
          "--others",
          "--exclude-standard",
          "-z",
          ...repositoryExcludes,
          "--",
          ".",
          ...this.skippedPathspecs,
        ],
        { timeoutMs: LIST_TIMEOUT_MS },
      ),
    ])
    // A name that ends with a slash is a nested git repository. It is a tree of its own.
    const unknownNames = splitNul(unknown)
    return {
      known: splitNul(known),
      unknown: unknownNames.filter((name) => !name.endsWith("/")),
      nestedRepositories: unknownNames
        .filter((name) => name.endsWith("/"))
        .map((name) => path.join(this.root.dir, name.slice(0, -1))),
      excludeFileSignature: excludeFileStats ? `${excludeFileStats.size}:${excludeFileStats.mtimeMs}` : "",
    }
  }

  /** Selects the dirty paths that the scan saves, and applies the size limits. */
  private async select(dirty: DirtyPaths): Promise<Selection> {
    const paths: string[] = []
    const hashOnly: string[] = []
    const skipped = new Map<string, string>()
    const newFileTimes = new Map<string, FileTimes>()
    const unverified = this.unverified
    let newFiles = 0
    let newBytes = 0

    const inspect = async (relative: string, known: boolean): Promise<void> => {
      const file = path.join(this.root.dir, relative)
      const stats = await lstat(file).catch(() => undefined)
      if (!stats || stats.isDirectory()) {
        // The file is gone, or a directory took its place. A known path leaves the index.
        if (known) paths.push(relative)
        return
      }
      if (!known) newFileTimes.set(relative, { changedAt: stats.ctimeMs, bornAt: stats.birthtimeMs })
      if (stats.isSymbolicLink()) {
        paths.push(relative)
        return
      }
      if (!stats.isFile()) return
      const isReadableFile = await isReadable(file)
      if (known && isReadableFile && stats.size > LIMITS.maxNewFileBytes) {
        // The user's repository can restore this file. Its hash is enough to see a later change.
        if (unverified === "all" || unverified.has(relative)) {
          hashOnly.push(relative)
          return
        }
      }
      const limit = known ? LIMITS.maxFileBytes : LIMITS.maxNewFileBytes
      if (stats.size > limit || !isReadableFile) {
        skipped.set(relative, `${stats.size}:${stats.mtimeMs}`)
        return
      }
      if (!known) {
        newFiles += 1
        newBytes += stats.size
      }
      paths.push(relative)
    }

    const candidates = [
      ...dirty.known.map((relative) => ({ relative, known: true })),
      ...dirty.unknown.map((relative) => ({ relative, known: false })),
    ]
    for (let start = 0; start < candidates.length; start += STAT_BATCH) {
      const batch = candidates.slice(start, start + STAT_BATCH)
      await Promise.all(batch.map((candidate) => inspect(candidate.relative, candidate.known)))
    }

    if (newFiles > LIMITS.maxScanFiles) {
      throw new ScanLimitError(`it has ${newFiles} new files (the limit is ${LIMITS.maxScanFiles})`)
    }
    if (newBytes > LIMITS.maxScanBytes) {
      const megabytes = Math.round(newBytes / MIB)
      throw new ScanLimitError(`its new files have ${megabytes} MB (the limit is ${LIMITS.maxScanBytes / MIB} MB)`)
    }
    return { paths, hashOnly, skipped, newFileTimes }
  }

  /**
   * Records the paths in the index. Paths that are gone leave the index.
   *
   * @param save Saves the content of the files. Without it, the index gets only their hashes.
   */
  private async updateIndex(paths: readonly string[], save: boolean): Promise<void> {
    const mode = save ? [] : ["--info-only"]
    await this.git(["update-index", "--add", "--remove", "--replace", ...mode, "-z", "--stdin"], {
      input: `${paths.join("\0")}\0`,
      timeoutMs: SAVE_TIMEOUT_MS,
    })
    this.indexAhead = true
  }

  /** Returns the skipped files that are new, changed or gone since the last scan. */
  private changedSkippedFiles(current: ReadonlyMap<string, string>): string[] {
    const changed: string[] = []
    for (const [file, signature] of current) {
      if (this.skipped.get(file) !== signature) changed.push(file)
    }
    for (const file of this.skipped.keys()) {
      if (!current.has(file)) changed.push(file)
    }
    return changed
  }

  private async writeTree(): Promise<string> {
    // An unchanged file can refer to a blob that the user's repository removed. That is not an error here.
    const output = await this.git(["write-tree", "--missing-ok"])
    return output.toString("utf8").trim()
  }

  private async diffTrees(fromTree: string, toTree: string): Promise<FileChange[]> {
    const output = await this.git(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", fromTree, toTree])
    const fields = splitNul(output)
    const changes: FileChange[] = []
    for (let index = 0; index + 1 < fields.length; index += 2) {
      // ":<mode before> <mode after> <blob before> <blob after> <status>", then the path.
      const [modeBefore = "", modeAfter = "", blobBefore = "", blobAfter = ""] = (fields[index] as string)
        .slice(1)
        .split(" ")
      if (modeBefore === GITLINK_MODE || modeAfter === GITLINK_MODE) continue
      changes.push({
        path: path.join(this.root.dir, fields[index + 1] as string),
        before: toFileState(modeBefore, blobBefore),
        after: toFileState(modeAfter, blobAfter),
      })
    }
    return changes
  }

  /**
   * Copies the blobs of the changes into the store, so that an undo does not
   * depend on the user's repository. A change with a blob that is not
   * available moves to the unsaved files. So does a change of a file that
   * a scan did not save: the index does not have its last content.
   */
  private async keepSavedOnly(changes: readonly FileChange[], unsavedRelative: readonly string[]): Promise<ScanResult> {
    const unsaved = new Set(unsavedRelative.map((relative) => path.join(this.root.dir, relative)))
    const candidates = changes.filter((change) => !unsaved.has(change.path))
    const blobs = candidates
      .flatMap((change) => [change.before, change.after])
      .flatMap((state) => (state ? [state.blob] : []))
    const missing = await this.store.importBlobs(blobs, this.root.repository?.objectsDir)
    const isSaved = (state: FileState): boolean => state === null || !missing.has(state.blob)
    const saved = candidates.filter((change) => isSaved(change.before) && isSaved(change.after))
    for (const change of candidates) {
      if (!saved.includes(change)) unsaved.add(change.path)
    }
    return { changes: saved, unsaved: [...unsaved], complete: true }
  }

  /** Copies the private index to the shared place. A new session starts from it. */
  private async share(): Promise<void> {
    const temporary = `${this.indexFile}.shared`
    try {
      await copyFile(this.indexFile, temporary)
      await rename(temporary, this.sharedIndexFile)
    } catch {
      await unlink(temporary).catch(() => undefined)
    }
  }

  /** Removes the indexes after a failed scan, so that the next scan starts clean. */
  private async discardIndexes(): Promise<void> {
    for (const file of [this.indexFile, `${this.indexFile}.lock`, this.sharedIndexFile]) {
      await unlink(file).catch(() => undefined)
    }
  }

  private git(
    args: readonly string[],
    options: { input?: string; timeoutMs?: number; okCodes?: readonly number[] } = {},
  ): Promise<Buffer> {
    return git(args, { cwd: this.root.dir, env: this.env, ...options })
  }
}

/** The tree is over a limit. Scans stop for this session. */
class ScanLimitError extends Error {}

/** Turns a relative path of the platform into a path as git writes it. */
function toGitPath(relative: string): string {
  return relative.split(path.sep).join("/")
}

function toFileState(mode: string, blob: string): FileState {
  return mode === ABSENT_MODE ? null : { blob, mode: mode as FileMode }
}

/** Copies an index file and keeps its time, which git uses to find files that changed. Returns false when there is no source. */
async function copyIndex(source: string, target: string): Promise<boolean> {
  try {
    const { atime, mtime } = await stat(source)
    await copyFile(source, target)
    await utimes(target, atime, mtime)
    return true
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

async function isReadable(file: string): Promise<boolean> {
  try {
    await access(file, constants.R_OK)
    return true
  } catch {
    return false
  }
}

async function isYoungerThan(file: string, ageMs: number): Promise<boolean> {
  try {
    return Date.now() - (await stat(file)).mtimeMs < ageMs
  } catch {
    return false
  }
}
