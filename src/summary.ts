import path from "node:path"
import { isInside, shortPath } from "./files.ts"
import type { RevertPlan, RevertStep } from "./restore.ts"
import type { LineStat, StatePair, Store } from "./store.ts"

/** An undo removes the changes of a message. A redo makes them again. */
export type Direction = "undo" | "redo"

/** What the user must know about a revert before it happens. */
export interface RevertFacts {
  direction: Direction
  plan: RevertPlan
  /** Files that the agent changed but that pi-undo did not save. */
  unsaved: readonly string[]
  /** Sentences about changes that pi-undo could not track. */
  notes: readonly string[]
  /** The directory where pi runs. Paths below it are shown without it. */
  cwd: string
}

const MAX_LISTED_FILES = 12
const MAX_NAMED_FILES = 5

/**
 * Describes a revert for the user: each file with the lines that the message
 * added and removed, the total, and what the revert cannot do.
 */
export async function describeRevert(store: Store, facts: RevertFacts): Promise<string> {
  const { direction, plan, cwd } = facts
  const sections: string[] = []
  if (plan.steps.length > 0) sections.push((await describeSteps(store, plan.steps, direction, cwd)).join("\n"))

  const remarks: string[] = []
  const changedLater = plan.steps.filter((step) => step.changedLater).map((step) => step.path)
  if (changedLater.length > 0) {
    const moment = direction === "undo" ? "the message" : "the undo"
    remarks.push(`Changed again after ${moment}. These newer changes go away too: ${nameFiles(changedLater, cwd)}`)
  }
  for (const skipped of plan.skipped) remarks.push(`Not reverted: ${displayPath(skipped.path, cwd)} ${skipped.reason}`)
  const planned = new Set([...plan.steps, ...plan.skipped].map((item) => item.path))
  const unsaved = facts.unsaved.filter((file) => !planned.has(file))
  if (unsaved.length > 0) remarks.push(`Not reverted, because pi-undo did not save them: ${nameFiles(unsaved, cwd)}`)
  remarks.push(...facts.notes)
  if (remarks.length > 0) sections.push(remarks.join("\n"))

  return sections.join("\n\n")
}

/** One line for each file, then the total. The counts are the lines that the message added and removed. */
async function describeSteps(
  store: Store,
  steps: readonly RevertStep[],
  direction: Direction,
  cwd: string,
): Promise<string[]> {
  // An undo goes from the state after the message to the state before it. The counts show the message itself.
  const pairs: StatePair[] = steps.map((step) =>
    direction === "undo" ? { from: step.target, to: step.current } : { from: step.current, to: step.target },
  )
  const stats = await store.lineStats(pairs)
  const names = steps.map((step) => displayPath(step.path, cwd))
  const listed = Math.min(steps.length, MAX_LISTED_FILES)
  const nameWidth = Math.max(...names.slice(0, listed).map((name) => name.length))

  const lines: string[] = []
  for (let index = 0; index < listed; index += 1) {
    const pair = pairs[index] as StatePair
    const status = pair.from === null ? "A" : pair.to === null ? "D" : "M"
    const stat = stats?.[index]
    const counts = stat ? describeCounts(stat) : ""
    lines.push(`  ${status} ${(names[index] as string).padEnd(nameWidth)}  ${counts}`.trimEnd())
  }
  if (steps.length > listed) lines.push(`  … and ${countFiles(steps.length - listed, "more")}`)

  const added = stats?.reduce((sum, stat) => sum + stat.added, 0)
  const removed = stats?.reduce((sum, stat) => sum + stat.removed, 0)
  lines.push(
    stats ? `Total: +${added}/-${removed} across ${countFiles(steps.length)}` : `Total: ${countFiles(steps.length)}`,
  )
  return lines
}

function describeCounts(stat: LineStat): string {
  if (stat.binary) return "binary"
  return [stat.added > 0 ? `+${stat.added}` : "", stat.removed > 0 ? `-${stat.removed}` : ""].filter(Boolean).join(" ")
}

/** Says "1 file" or "N files". A word in `adjective` comes before "file", as in "2 more files". */
export function countFiles(count: number, adjective = ""): string {
  const noun = count === 1 ? "file" : "files"
  return adjective ? `${count} ${adjective} ${noun}` : `${count} ${noun}`
}

/** Shortens a text to one line of at most `maxLength` characters. */
export function shorten(text: string, maxLength: number): string {
  const line = text.trim().split(/\s+/).join(" ")
  return line.length <= maxLength ? line : `${line.slice(0, maxLength - 1)}…`
}

function nameFiles(files: readonly string[], cwd: string): string {
  const named = files.slice(0, MAX_NAMED_FILES).map((file) => displayPath(file, cwd))
  const rest = files.length - named.length
  return rest > 0 ? `${named.join(", ")} and ${rest} more` : named.join(", ")
}

/** The path as the user knows it: without the directory where pi runs, or with `~` for the home directory. */
function displayPath(file: string, cwd: string): string {
  return isInside(cwd, file) ? path.relative(cwd, file) : shortPath(file)
}
