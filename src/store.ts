import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { devNull } from "node:os"
import path from "node:path"
import { BlobStore } from "./blobs.ts"
import { git, splitNul, userGitEnv } from "./git.ts"
import type { FileState } from "./types.ts"

/** Line counts of one file difference. */
export interface LineStat {
  added: number
  removed: number
  binary: boolean
}

/** Two states of one file to compare. */
export interface StatePair {
  from: FileState
  to: FileState
}

/**
 * Settings of the store's git repository. They make git save file contents
 * byte for byte, and they turn off everything that a plumbing command does
 * not need. `ignorecase` and `precomposeunicode` have the values that
 * `git init` selects on each platform.
 */
function repositoryConfig(excludesFile: string | undefined): string {
  const caseInsensitive = process.platform === "darwin" || process.platform === "win32"
  const lines = [
    "[core]",
    "\trepositoryformatversion = 0",
    "\tbare = true",
    "\tautocrlf = false",
    "\tsafecrlf = false",
    "\tfsmonitor = false",
    "\tuntrackedCache = false",
    "\tsymlinks = true",
    "\tfilemode = true",
    `\tignorecase = ${caseInsensitive}`,
    `\tprecomposeunicode = ${process.platform === "darwin"}`,
    "\tlooseCompression = 1",
    ...(excludesFile ? [`\texcludesFile = ${JSON.stringify(excludesFile)}`] : []),
    "[gc]",
    "\tauto = 0",
  ]
  return `${lines.join("\n")}\n`
}

/** Git attributes for all files: no line-ending conversion and no filters (for example Git LFS). */
const ATTRIBUTES = "* -text -filter -ident -working-tree-encoding -eol\n"

/**
 * The place where pi-undo keeps saved file contents: one git object
 * directory for all projects. Blobs are loose objects, so `BlobStore` reads
 * and writes them without git. git is necessary for scans and line counts only.
 */
export class Store {
  readonly dir: string
  readonly blobs: BlobStore
  private readonly gitDir: string
  private readonly excludes: readonly string[]
  private layout: Promise<void> | undefined

  constructor(dir: string, excludes: readonly string[]) {
    this.dir = dir
    this.gitDir = path.join(dir, "objects.git")
    this.blobs = new BlobStore(path.join(this.gitDir, "objects"))
    this.excludes = excludes
  }

  /** Creates the git repository of the store. Safe to call again: the work is done one time. */
  ensure(): Promise<void> {
    this.layout ??= this.createLayout().catch((error: unknown) => {
      this.layout = undefined
      throw error
    })
    return this.layout
  }

  /** The environment for a git command that works on the store. */
  gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      ...userGitEnv(),
      GIT_DIR: this.gitDir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
      ...extra,
    }
  }

  /** Reports whether the store has the blob, and marks the blob as used now. */
  async has(id: string): Promise<boolean> {
    return (await this.blobs.touch(id)) || (await this.read(id)) !== undefined
  }

  /** Returns the content of a saved blob, or `undefined` when the store does not have it. */
  async read(id: string): Promise<Buffer | undefined> {
    const loose = await this.blobs.read(id)
    if (loose) return loose
    // A blob can be in a pack file when someone ran `git gc` on the store by hand.
    try {
      return await git(["cat-file", "blob", id], { env: this.gitEnv() })
    } catch {
      return undefined
    }
  }

  /**
   * Makes sure that the store itself has the blobs. A blob can be in the
   * object directory of the user's repository only. Such a blob is copied.
   * Returns the ids of the blobs that are not available.
   */
  async importBlobs(ids: readonly string[], objectsDir: string | undefined): Promise<Set<string>> {
    const absent: string[] = []
    for (const id of new Set(ids)) {
      if (!(await this.blobs.touch(id))) absent.push(id)
    }
    if (absent.length === 0) return new Set()

    const missing = new Set(absent)
    if (!objectsDir) return missing
    try {
      const output = await git(["cat-file", "--batch"], {
        env: this.gitEnv({ GIT_ALTERNATE_OBJECT_DIRECTORIES: objectsDir }),
        input: `${absent.join("\n")}\n`,
      })
      for (const [id, content] of parseBatch(output)) {
        await this.blobs.write(content)
        missing.delete(id)
      }
    } catch {
      // The blobs stay in the missing set.
    }
    return missing
  }

  /**
   * Counts the added and removed lines of each pair. The result has the same
   * order as `pairs`. Returns `undefined` when git cannot make the counts.
   */
  async lineStats(pairs: readonly StatePair[]): Promise<LineStat[] | undefined> {
    try {
      await this.ensure()
      const [fromTree, toTree] = await this.writeTrees(pairs)
      const comparison = ["diff-tree", "-r", "-z", "--numstat", "--no-renames", "--no-ext-diff", fromTree, toTree]
      const output = await git(comparison, { env: this.gitEnv() })
      const stats: LineStat[] = pairs.map(() => ({ added: 0, removed: 0, binary: false }))
      for (const row of splitNul(output)) {
        const [added = "0", removed = "0", name = ""] = row.split("\t")
        const stat = stats[Number(name)]
        if (!stat) continue
        stat.binary = added === "-"
        stat.added = stat.binary ? 0 : Number(added)
        stat.removed = stat.binary ? 0 : Number(removed)
      }
      return stats
    } catch {
      return undefined
    }
  }

  /**
   * Writes two flat git trees: one of the `from` states and one of the `to`
   * states. Entry `n` of a tree is the state of pair `n`. Returns the tree ids.
   */
  private async writeTrees(pairs: readonly StatePair[]): Promise<[string, string]> {
    const entriesOf = (states: readonly FileState[]) =>
      states.flatMap((state, index) => (state ? [`${state.mode} blob ${state.blob}\t${index}\n`] : [])).join("")
    // In batch mode, an empty line ends a tree.
    const input = `${entriesOf(pairs.map((pair) => pair.from))}\n${entriesOf(pairs.map((pair) => pair.to))}\n`
    const output = await git(["mktree", "--batch"], { env: this.gitEnv(), input })
    const [fromTree, toTree] = output.toString("utf8").trim().split("\n")
    if (!fromTree || !toTree) throw new Error("git mktree did not write two trees")
    return [fromTree, toTree]
  }

  private async createLayout(): Promise<void> {
    for (const directory of ["objects/info", "objects/pack", "refs/heads", "info"]) {
      await mkdir(path.join(this.gitDir, directory), { recursive: true })
    }
    await writeIfChanged(path.join(this.gitDir, "HEAD"), "ref: refs/heads/main\n")
    await writeIfChanged(path.join(this.gitDir, "config"), repositoryConfig(await userExcludesFile()))
    await writeIfChanged(path.join(this.gitDir, "info", "attributes"), ATTRIBUTES)
    await writeIfChanged(path.join(this.gitDir, "info", "exclude"), `${this.excludes.join("\n")}\n`)
  }
}

/** The user's global gitignore file, when the user's git configuration sets one. */
async function userExcludesFile(): Promise<string | undefined> {
  try {
    const output = await git(["config", "--global", "--get", "--path", "core.excludesFile"], {
      env: userGitEnv(),
      okCodes: [0, 1],
    })
    return output.toString("utf8").trim() || undefined
  } catch {
    return undefined
  }
}

/** Writes the file in one step, and only when the content is different. Other processes read these files. */
async function writeIfChanged(file: string, content: string): Promise<void> {
  const current = await readFile(file, "utf8").catch(() => undefined)
  if (current === content) return
  const temporary = `${file}.${randomBytes(4).toString("hex")}.tmp`
  await writeFile(temporary, content)
  await rename(temporary, file)
}

/** Reads the output of `git cat-file --batch`: the blobs that git found, by id. */
function parseBatch(output: Buffer): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>()
  let offset = 0
  while (offset < output.length) {
    const lineEnd = output.indexOf(0x0a, offset)
    if (lineEnd < 0) break
    const [id = "", type, size] = output.toString("utf8", offset, lineEnd).split(" ")
    offset = lineEnd + 1
    if (size === undefined) continue // "<id> missing"
    const length = Number(size)
    if (type === "blob") blobs.set(id, output.subarray(offset, offset + length))
    offset += length + 1
  }
  return blobs
}
