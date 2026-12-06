import { readFileSync } from "node:fs"
import path from "node:path"
import { getAgentDir } from "@earendil-works/pi-coding-agent"

const MIB = 1024 * 1024

/** Fixed limits. They keep pi-undo fast and its store small. */
export const LIMITS = {
  /** The largest file that pi-undo saves. */
  maxFileBytes: 64 * MIB,
  /** The largest file that a scan saves when it sees the file for the first time. Larger new files are build output or data. */
  maxNewFileBytes: 2 * MIB,
  /** The largest number of files that one scan saves. */
  maxScanFiles: 10_000,
  /** The largest total size that one scan saves. */
  maxScanBytes: 256 * MIB,
  /** The largest number of directory trees that one session scans. */
  maxRoots: 8,
} as const

/**
 * Paths that scans always skip, in gitignore syntax. They hold dependencies
 * and caches that tools make again. A `.gitignore` in the project adds to this list.
 */
export const BUILT_IN_EXCLUDES: readonly string[] = [
  "node_modules/",
  "bower_components/",
  ".venv/",
  "venv/",
  "__pycache__/",
  "*.pyc",
  ".pytest_cache/",
  ".mypy_cache/",
  ".ruff_cache/",
  ".tox/",
  ".gradle/",
  ".next/",
  ".nuxt/",
  ".turbo/",
  ".parcel-cache/",
  ".cache/",
  "Pods/",
  "DerivedData/",
  ".dart_tool/",
  ".terraform/",
  ".DS_Store",
  "Thumbs.db",
]

export interface Config {
  /** More gitignore patterns that scans skip. */
  exclude: string[]
  /** The number of days that pi-undo keeps saved file contents. */
  retentionDays: number
}

export const DEFAULT_CONFIG: Config = { exclude: [], retentionDays: 30 }

/** The directory where pi keeps the session files of all projects, unless the user selects another one. */
export function defaultSessionsDir(): string {
  return path.join(getAgentDir(), "sessions")
}

/** The directory for all pi-undo data. */
export function dataDir(): string {
  // git runs in the directory of each project, so the path must not depend on the current directory.
  return path.resolve(process.env.PI_UNDO_DIR ?? path.join(getAgentDir(), "pi-undo"))
}

/**
 * Reads `pi-undo.json` from the pi agent directory. The file is optional.
 * A key that is missing or not valid gets its default value. Keys of
 * pi-undo before 1.0 (`excludeDirectories`, `maxFiles`) are ignored.
 */
export function loadConfig(file = path.join(getAgentDir(), "pi-undo.json")): Config {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return DEFAULT_CONFIG
  }
  if (typeof raw !== "object" || raw === null) return DEFAULT_CONFIG
  const { exclude: patterns, retentionDays: days } = raw as Record<string, unknown>
  const exclude = Array.isArray(patterns)
    ? patterns.filter((pattern): pattern is string => typeof pattern === "string" && pattern.trim() !== "")
    : DEFAULT_CONFIG.exclude
  const retentionDays =
    typeof days === "number" && Number.isFinite(days) && days > 0 ? days : DEFAULT_CONFIG.retentionDays
  return { exclude, retentionDays }
}
