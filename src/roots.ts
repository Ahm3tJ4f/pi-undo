import type { Dirent } from "node:fs"
import { access, lstat, readdir } from "node:fs/promises"
import path from "node:path"
import ignore from "ignore"
import { LIMITS } from "./config.ts"
import { git, userGitEnv } from "./git.ts"

/** A directory tree that pi-undo scans for changes around shell commands. */
export interface Root {
  /** Absolute path of the tree, with symbolic links resolved. */
  readonly dir: string
  /** Set when the tree is a git working tree. */
  readonly repository?: GitRepository
}

/** The parts of the user's git repository that pi-undo reads. pi-undo never writes to them. */
export interface GitRepository {
  readonly objectsDir: string
  /** The repository's `info/exclude` file. */
  readonly excludeFile: string
  /** The index file of the working tree. */
  readonly indexFile: string
}

/** Finds the directory trees that a session scans. */
export class RootFinder {
  private readonly excludes: readonly string[]
  private readonly described = new Map<string, Promise<Root>>()

  constructor(excludes: readonly string[]) {
    this.excludes = excludes
  }

  /**
   * The tree for the directory where pi runs: its git working tree, or the
   * directory itself when it is not in a repository and is small. Returns
   * `undefined` for a large directory without git, for example the home directory.
   */
  async sessionRoot(cwd: string): Promise<Root | undefined> {
    const gitRoot = await this.gitRootOf(cwd)
    if (gitRoot) return gitRoot
    return (await isSmallTree(cwd, this.excludes)) ? { dir: cwd } : undefined
  }

  /** The git working tree that contains the directory. */
  async gitRootOf(directory: string): Promise<Root | undefined> {
    let current = directory
    for (;;) {
      if (await exists(path.join(current, ".git"))) return this.describe(current)
      const parent = path.dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }

  private describe(dir: string): Promise<Root> {
    let root = this.described.get(dir)
    if (!root) {
      root = describeRepository(dir)
      this.described.set(dir, root)
    }
    return root
  }
}

async function describeRepository(dir: string): Promise<Root> {
  try {
    const output = await git(
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-object-format",
        "--git-common-dir",
        "--git-path",
        "info/exclude",
        "--git-path",
        "index",
      ],
      { cwd: dir, env: userGitEnv() },
    )
    const [objectFormat, commonDir, excludeFile, indexFile] = output.toString("utf8").split("\n")
    // The store uses SHA-1 object ids. It cannot share objects with a SHA-256 repository.
    if (objectFormat === "sha1" && commonDir && excludeFile && indexFile) {
      return { dir, repository: { objectsDir: path.join(commonDir, "objects"), excludeFile, indexFile } }
    }
  } catch {
    // git cannot read this repository.
  }
  // Scan the tree as a plain directory. Its .gitignore files still apply.
  return { dir }
}

/**
 * Reports whether a directory without git is small enough to scan. The walk
 * stops when the tree is over a limit, so a huge tree costs little time.
 * Nested git repositories do not count: each one is a tree of its own.
 */
export async function isSmallTree(root: string, excludes: readonly string[]): Promise<boolean> {
  const excluded = ignore().add([...excludes])
  let files = 0
  let bytes = 0
  const pending = [root]

  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    let entries: Dirent[]
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    if (directory !== root && entries.some((entry) => entry.name === ".git")) continue

    for (const entry of entries) {
      const file = path.join(directory, entry.name)
      const relative = path.relative(root, file).split(path.sep).join("/")
      if (entry.isDirectory()) {
        if (!excluded.ignores(`${relative}/`)) pending.push(file)
        continue
      }
      if (!entry.isFile() || excluded.ignores(relative)) continue

      files += 1
      if (files > LIMITS.maxScanFiles) return false
      const size = await lstat(file).then(
        (stats) => stats.size,
        () => 0,
      )
      if (size > LIMITS.maxNewFileBytes) continue
      bytes += size
      if (bytes > LIMITS.maxScanBytes) return false
    }
  }
  return true
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}
