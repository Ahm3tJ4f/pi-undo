/** The git file modes that pi-undo saves: file, executable file, symbolic link. */
export type FileMode = "100644" | "100755" | "120000"

/** The content and mode of a file at one moment. `null` means that the file does not exist. */
export type FileState = { readonly blob: string; readonly mode: FileMode } | null

/** One file that changed: its state before the change and after it. */
export interface FileChange {
  /** Absolute path. Symbolic links in the directory part are resolved. */
  readonly path: string
  readonly before: FileState
  readonly after: FileState
}

/** A change with the times at which its two states were seen. */
export interface TimedChange extends FileChange {
  /** When `before` was read (milliseconds since the epoch). */
  readonly capturedAt: number
  /** When `after` was read. */
  readonly observedAt: number
}

/** What pi-undo knows about the files that the agent changed in some period. */
export interface ChangeReport {
  changes: TimedChange[]
  /** Files that changed but whose content was not saved, for example very large files. Undo does not touch them. */
  unsaved?: string[]
  /** Sentences for the user about changes that pi-undo could not track. */
  notes?: string[]
}

/** Session entry type for file changes that the agent made. */
export const CHANGES_ENTRY = "pi-undo/changes"

/** Session entry type that an undo leaves behind. `/redo` reads it. */
export const UNDONE_ENTRY = "pi-undo/undone"

/**
 * Session entry type that only marks a position of the conversation. pi can
 * go back to a position only when an entry holds it, and after a restart pi
 * continues from the last entry of the session file.
 */
export const ANCHOR_ENTRY = "pi-undo/anchor"

/** Session entry type of pi-undo versions before 1.0. Their file changes cannot be undone. */
export const LEGACY_CHECKPOINT_ENTRY = "pi-undo/checkpoint"

/** Data of a `pi-undo/changes` entry: what changed since the entry before it. */
export interface ChangesData extends ChangeReport {
  v: 1
  /** How many bytes of the subagent inbox were read when this entry was written. */
  inboxOffset?: number
  /**
   * The session that the inbox belongs to. A fork of a session has copies
   * of its entries but another inbox, and the offset is not valid there.
   */
  inboxSession?: string
}

/** Data of a `pi-undo/undone` entry. */
export interface UndoneData {
  v: 1
  /** The user message that the undo removed from the conversation. */
  userEntryId: string
  /** The last entry of the conversation before the undo. Redo goes back to it. */
  leafId: string
  /** What the undo did to the files. Redo reverts these changes. */
  changes: FileChange[]
}

export function sameState(left: FileState, right: FileState): boolean {
  if (left === null || right === null) return left === right
  return left.blob === right.blob && left.mode === right.mode
}
