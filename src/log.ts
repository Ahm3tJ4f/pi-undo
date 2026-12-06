import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import { dataDir } from "./config.ts"

/**
 * Writes an internal error to `errors.log` in the data directory.
 *
 * pi-undo works in the background of each tool call. An error there must not
 * stop the agent and must not show a warning each time. The log is the place
 * to look when an undo misses a file.
 */
export function logError(task: string, error: unknown): void {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
  try {
    mkdirSync(dataDir(), { recursive: true })
    appendFileSync(path.join(dataDir(), "errors.log"), `${new Date().toISOString()} ${task}: ${text}\n`)
  } catch {
    // The log is not available. There is no other place to report the error.
  }
}
