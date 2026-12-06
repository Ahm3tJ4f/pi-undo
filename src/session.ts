import type { SessionEntry } from "@earendil-works/pi-coding-agent"
import { combineReports } from "./changes.ts"
import {
  CHANGES_ENTRY,
  type ChangeReport,
  type ChangesData,
  LEGACY_CHECKPOINT_ENTRY,
  UNDONE_ENTRY,
  type UndoneData,
} from "./types.ts"

/** The user message that `/undo` reverts, with what the agent did after it. */
export interface UndoTarget {
  /** The session entry of the message. */
  userEntryId: string
  /** The text of the message. */
  prompt: string
  /** The number of images in the message. pi does not put them back into the editor. */
  imageCount: number
  /** What the agent changed after the message. */
  report: ChangeReport
  /** True when a pi-undo version before 1.0 recorded the message. Its file changes are not known. */
  isLegacy: boolean
}

/** Entry types that are part of the conversation. An undo is not the last action any more when one follows it. */
const CONVERSATION_ENTRIES = new Set(["message", "custom_message", "compaction", "branch_summary"])

/**
 * Finds the last user message of the conversation and what the agent changed after it.
 *
 * @param branch The entries from the start of the session to the current position.
 */
export function findUndoTarget(branch: readonly SessionEntry[]): UndoTarget | undefined {
  const userIndex = branch.findLastIndex(isUserMessage)
  const userEntry = branch[userIndex]
  if (userEntry?.type !== "message" || userEntry.message.role !== "user") return undefined

  const later = branch.slice(userIndex + 1)
  const content = userEntry.message.content
  const parts = typeof content === "string" ? [{ type: "text" as const, text: content }] : content
  return {
    userEntryId: userEntry.id,
    prompt: parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
    imageCount: parts.filter((part) => part.type === "image").length,
    report: combineReports(later.flatMap((entry) => changesOf(entry) ?? [])),
    isLegacy: later.some((entry) => entry.type === "custom" && entry.customType === LEGACY_CHECKPOINT_ENTRY),
  }
}

/** Returns the data of the last undo when the undo is still the last action of the conversation. */
export function findRedoTarget(branch: readonly SessionEntry[]): UndoneData | undefined {
  for (const entry of branch.toReversed()) {
    const undone = undoneOf(entry)
    if (undone) return undone
    if (CONVERSATION_ENTRIES.has(entry.type)) return undefined
  }
  return undefined
}

/** Returns how much of its subagent inbox the session read already, or `undefined` when it never read it. */
export function lastInboxOffset(entries: readonly SessionEntry[], sessionId: string): number | undefined {
  let offset: number | undefined
  for (const entry of entries) {
    const changes = changesOf(entry)
    if (changes?.inboxSession === sessionId) offset = Math.max(offset ?? 0, changes.inboxOffset ?? 0)
  }
  return offset
}

function isUserMessage(entry: SessionEntry): boolean {
  return entry.type === "message" && entry.message.role === "user"
}

function changesOf(entry: SessionEntry): ChangesData | undefined {
  if (entry.type !== "custom" || entry.customType !== CHANGES_ENTRY) return undefined
  const data = entry.data as Partial<ChangesData> | undefined
  return data?.v === 1 && Array.isArray(data.changes) ? (data as ChangesData) : undefined
}

function undoneOf(entry: SessionEntry): UndoneData | undefined {
  if (entry.type !== "custom" || entry.customType !== UNDONE_ENTRY) return undefined
  const data = entry.data as Partial<UndoneData> | undefined
  const isValid = data?.v === 1 && typeof data.leafId === "string" && Array.isArray(data.changes)
  return isValid ? (data as UndoneData) : undefined
}
