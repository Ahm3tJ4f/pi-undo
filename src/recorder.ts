import { randomBytes } from "node:crypto"
import { lstat } from "node:fs/promises"
import path from "node:path"
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent"
import { ChangeLog, timestamp } from "./changes.ts"
import { defaultSessionsDir, LIMITS } from "./config.ts"
import { canonicalPath, captureFile, resolveToolPath, UnsavedFileError } from "./files.ts"
import { findTopSessionId, type Inbox } from "./inbox.ts"
import { logError } from "./log.ts"
import { mentionedPaths, pathsInToolInput } from "./mentions.ts"
import { Mutex } from "./mutex.ts"
import type { RootFinder } from "./roots.ts"
import { lastInboxOffset } from "./session.ts"
import type { Store } from "./store.ts"
import { ScannedTrees } from "./trees.ts"
import { CHANGES_ENTRY, type ChangesData, type FileState } from "./types.ts"

const FILE_TOOLS = new Set(["write", "edit"])
const SHELL_TOOLS = new Set(["bash", "powershell"])
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"])
/**
 * Tools of well-known extensions that only ask the user, wait, or search.
 * The user can work for a long time while such a tool waits. A scan around
 * the tool would record that work as changes of the agent. Other tools say
 * that they do not write with the `readOnlyHint` annotation.
 */
const PASSIVE_TOOLS = new Set([
  "ask_user_question",
  "bg_wait",
  "ffgrep",
  "fffind",
  "list_peers",
  "message_peer",
  "tool_search",
])

/** A file whose state was saved before a tool call. The state after the call completes the change. */
interface OpenCapture {
  path: string
  before: FileState
  capturedAt: number
  /** Changes when the file changes. Set for files that the tool only names: most of them do not change. */
  signature?: string
}

/**
 * Records the files that the agent changes, and writes them to the session.
 *
 * It learns about changes in three ways:
 * - A file tool (`write`, `edit`) names its file. The file is saved before and after the call.
 * - A shell command can change any file, and so can a tool of another
 *   extension (for example a tool that runs a subagent). The directory trees
 *   of the session are scanned before the first such call of a turn and at
 *   the end of the turn.
 * - A shell command or another tool names files. These are saved before and
 *   after the call, because a scan does not see files that git ignores or
 *   files outside the scanned trees.
 *
 * At the end of each turn, the changes go into a `pi-undo/changes` entry of
 * the session. A subagent also sends them to the session that started it.
 */
export class Recorder {
  private readonly pi: ExtensionAPI
  private readonly store: Store
  private readonly finder: RootFinder
  private readonly inbox: Inbox
  private readonly log = new ChangeLog()
  private readonly openCaptures = new Map<string, OpenCapture[]>()
  private readonly readOnlyHints = new Map<string, boolean>()
  private readonly entryWrites = new Mutex()
  private trees: ScannedTrees | undefined
  /** The scan before the first call of this turn that can change any file. `undefined` when there was no such call. */
  private scanBeforeTurn: Promise<void> | undefined
  private shellRanThisTurn = false
  private sessionId = ""
  private inboxOffset = 0
  /** The session that started this one as a subagent, at the top of the chain. */
  private topSessionId: Promise<string | undefined> = Promise.resolve(undefined)

  constructor(pi: ExtensionAPI, store: Store, finder: RootFinder, inbox: Inbox) {
    this.pi = pi
    this.store = store
    this.finder = finder
    this.inbox = inbox
  }

  /** The directories of the scanned trees. */
  get treeDirectories(): string[] {
    return this.trees?.directories ?? []
  }

  /** Starts to record for the session of `ctx`. */
  async start(ctx: ExtensionContext): Promise<void> {
    const session = ctx.sessionManager
    this.log.clear()
    this.openCaptures.clear()
    this.readOnlyHints.clear()
    this.scanBeforeTurn = undefined
    this.shellRanThisTurn = false
    this.sessionId = session.getSessionId()
    // Reports that came before pi-undo knew this session have no message that they belong to. They are left out.
    this.inboxOffset = lastInboxOffset(session.getEntries(), this.sessionId) ?? (await this.inbox.size(this.sessionId))
    this.topSessionId = findTopSessionId(session.getSessionFile(), session.getHeader()?.parentSession).catch(
      () => undefined,
    )
    const instanceId = randomBytes(4).toString("hex")
    const skippedDirs = await unscannedDirectories(this.store.dir, session.getSessionDir())
    this.trees = new ScannedTrees(this.store, this.finder, instanceId, skippedDirs)
    this.trees.open(await canonicalPath(ctx.cwd))
  }

  /** Saves the state of the files that the tool can change. Runs before the tool. */
  async beforeTool(event: ToolCallEvent, ctx: ExtensionContext): Promise<void> {
    const input = event.input as Record<string, unknown>
    if (this.isReadOnly(event.toolName)) return
    if (FILE_TOOLS.has(event.toolName)) {
      if (typeof input.path === "string") await this.captureToolFile(event.toolCallId, input.path, ctx.cwd)
    } else if (SHELL_TOOLS.has(event.toolName)) {
      if (typeof input.command === "string") await this.prepareForShell(event.toolCallId, input.command, ctx.cwd)
    } else {
      await this.scanOncePerTurn()
      await this.captureNamedFiles(event.toolCallId, pathsInToolInput(input, ctx.cwd))
    }
  }

  /** Records what the tool changed in the files that were saved before it. */
  async afterTool(event: ToolResultEvent): Promise<void> {
    await this.closeCaptures(event.toolCallId)
  }

  /**
   * Records what the tools changed since the last call, and writes the
   * changes to the session. It runs at the end of each turn. It also runs
   * at the end and at the start of a run, for a turn that had no end event.
   */
  async endTurn(): Promise<void> {
    // A tool that was stopped has no result event. Its files are compared here.
    for (const toolCallId of [...this.openCaptures.keys()]) await this.closeCaptures(toolCallId)
    if (this.scanBeforeTurn && this.trees) {
      const shellRan = this.shellRanThisTurn
      this.scanBeforeTurn = undefined
      this.shellRanThisTurn = false
      this.log.merge(await this.trees.collect(shellRan))
    }
    await this.flush()
  }

  /**
   * Writes the changes that are not in the session yet into a session entry.
   * These are the changes of this session and the changes that subagents sent.
   *
   * @param waitForScans Waits for scans that still run, so that nothing is missing.
   */
  flush(waitForScans = false): Promise<void> {
    return this.entryWrites.run(async () => {
      if (waitForScans) await this.trees?.settle()
      if (this.trees) this.log.merge(this.trees.take())

      const received = await this.inbox.read(this.sessionId, this.inboxOffset)
      for (const report of received.reports) this.log.merge(report)
      const inboxAdvanced = received.offset !== this.inboxOffset
      if (this.log.isEmpty && !inboxAdvanced) return

      const report = this.log.report()
      const hasContent = report.changes.length > 0 || report.unsaved !== undefined || report.notes !== undefined
      if (hasContent || inboxAdvanced) {
        const inboxPosition = inboxAdvanced ? { inboxOffset: received.offset, inboxSession: this.sessionId } : {}
        const data: ChangesData = { v: 1, ...report, ...inboxPosition }
        // The log is cleared only after this call. When the call fails, the changes stay for the next try.
        this.pi.appendEntry(CHANGES_ENTRY, data)
      }
      this.log.clear()
      this.inboxOffset = received.offset

      const topSessionId = await this.topSessionId
      if (topSessionId && hasContent) await this.inbox.append(topSessionId, report)
    })
  }

  /** Writes the last changes and gives the indexes of the trees to future sessions. */
  async stop(): Promise<void> {
    await this.flush().catch((error: unknown) => logError("write the last changes", error))
    await this.trees?.close()
    this.trees = undefined
  }

  private isReadOnly(toolName: string): boolean {
    if (READ_ONLY_TOOLS.has(toolName) || PASSIVE_TOOLS.has(toolName)) return true
    let hint = this.readOnlyHints.get(toolName)
    if (hint === undefined) {
      const tool = this.pi.getAllTools().find((candidate) => candidate.name === toolName)
      hint = tool?.annotations?.readOnlyHint === true
      this.readOnlyHints.set(toolName, hint)
    }
    return hint
  }

  /** Saves the file of a file tool. The tool writes through a symbolic link, so the link is resolved. */
  private async captureToolFile(toolCallId: string, toolPath: string, cwd: string): Promise<void> {
    const file = await canonicalPath(resolveToolPath(toolPath, cwd))
    try {
      const before = await captureFile(this.store.blobs, file, LIMITS.maxFileBytes)
      this.open(toolCallId, { path: file, before, capturedAt: timestamp() })
    } catch (error) {
      if (!(error instanceof UnsavedFileError)) throw error
      // A path that is not a regular file is a directory or a device. The tool cannot write it.
      if (error.reason === "is too large") this.log.addUnsaved(file)
    }
  }

  private async prepareForShell(toolCallId: string, command: string, cwd: string): Promise<void> {
    const mentions = mentionedPaths(command, cwd)
    for (const directory of await directoriesOf(mentions)) await this.trees?.include(directory)
    this.shellRanThisTurn = true
    await this.scanOncePerTurn()
    await this.captureNamedFiles(toolCallId, mentions)
  }

  /** Scans the trees before the first call of a turn that can change any file. The scan at the end of the turn finds what changed. */
  private async scanOncePerTurn(): Promise<void> {
    if (!this.trees) return
    this.scanBeforeTurn ??= this.trees.sync()
    await this.scanBeforeTurn
  }

  /**
   * Saves the files that a tool names. A name can be a symbolic link. The
   * tool can replace the link or write through it, so both the link and its
   * target are saved.
   */
  private async captureNamedFiles(toolCallId: string, names: readonly string[]): Promise<void> {
    const files = new Set<string>()
    for (const name of names) {
      const directory = await canonicalPath(path.dirname(name)).catch(() => undefined)
      if (!directory) continue
      files.add(path.join(directory, path.basename(name)))
      files.add(await canonicalPath(name).catch(() => name))
    }
    for (const file of files) {
      try {
        const signature = await signatureOf(file)
        const before = await captureFile(this.store.blobs, file, LIMITS.maxNewFileBytes)
        this.open(toolCallId, { path: file, before, capturedAt: timestamp(), signature })
      } catch {
        // The name is a directory, a large file, or not a path at all. A scan covers it or nothing does.
      }
    }
  }

  private open(toolCallId: string, capture: OpenCapture): void {
    const captures = this.openCaptures.get(toolCallId)
    if (captures) captures.push(capture)
    else this.openCaptures.set(toolCallId, [capture])
  }

  private async closeCaptures(toolCallId: string): Promise<void> {
    const captures = this.openCaptures.get(toolCallId)
    if (!captures) return
    this.openCaptures.delete(toolCallId)
    for (const capture of captures) {
      if (capture.signature !== undefined && capture.signature === (await signatureOf(capture.path))) continue
      const { path: file, before, capturedAt } = capture
      try {
        const after = await captureFile(this.store.blobs, file, LIMITS.maxFileBytes)
        this.log.add({ path: file, before, after, capturedAt, observedAt: timestamp() })
      } catch (error) {
        if (!(error instanceof UnsavedFileError)) throw error
        if (error.reason === "is too large") {
          // The old content is saved, but the new content is not. An undo would lose the new content.
          this.log.addUnsaved(file)
        } else {
          // A directory took the place of the file, or the path was never a file. The file itself does not exist.
          this.log.add({ path: file, before, after: null, capturedAt, observedAt: timestamp() })
        }
      }
    }
  }
}

/**
 * The directories that scans never read: the store, and the session files
 * of pi. pi and pi-undo write them all the time. A session that is only in
 * memory has no directory.
 */
async function unscannedDirectories(storeDir: string, sessionDir: string): Promise<string[]> {
  const directories = [storeDir, sessionDir, defaultSessionsDir()].filter((directory) => path.isAbsolute(directory))
  return Promise.all(directories.map((directory) => canonicalPath(directory)))
}

/** The directories among the paths, and the directories of the other paths. */
async function directoriesOf(paths: readonly string[]): Promise<Set<string>> {
  const directories = new Set<string>()
  for (const candidate of paths) {
    const stats = await lstat(candidate).catch(() => undefined)
    const directory = stats?.isDirectory() ? candidate : path.dirname(candidate)
    directories.add(await canonicalPath(directory).catch(() => directory))
  }
  return directories
}

/** A text that changes when the file changes. It costs one system call. */
async function signatureOf(file: string): Promise<string> {
  try {
    const stats = await lstat(file)
    return `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.mode}`
  } catch {
    return "missing"
  }
}
