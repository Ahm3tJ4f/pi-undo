import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import { canonicalPath } from "./files.ts"
import { logError } from "./log.ts"
import { Mutex } from "./mutex.ts"
import type { Recorder } from "./recorder.ts"
import { applyRevert, planRevert, RevertError, type RevertPlan, revertChanges } from "./restore.ts"
import { findRedoTarget, findUndoTarget, type UndoTarget } from "./session.ts"
import type { Store } from "./store.ts"
import { countFiles, describeRevert, shorten } from "./summary.ts"
import { ANCHOR_ENTRY, type FileChange, UNDONE_ENTRY, type UndoneData } from "./types.ts"

const PROMPT_PREVIEW_LENGTH = 60
const STATUS_KEY = "pi-undo"
/** A wait for a scan that is shorter than this shows no status. */
const SCAN_NOTICE_DELAY_MS = 700

/** Adds the commands `/undo`, `/redo` and `/diff` to pi. */
export function registerCommands(pi: ExtensionAPI, store: Store, recorder: Recorder): void {
  const commands = new Commands(pi, store, recorder)
  // One command runs at a time: two reverts must not write the same files together.
  const queue = new Mutex()
  const handle = (name: string, command: (ctx: ExtensionCommandContext) => Promise<void>) => {
    return (_args: string, ctx: ExtensionCommandContext) =>
      queue
        .run(() => command(ctx))
        .catch((error: unknown) => {
          logError(`/${name}`, error)
          ctx.ui.notify(`/${name} failed: ${error instanceof Error ? error.message : String(error)}`, "error")
        })
  }

  pi.registerCommand("undo", {
    description: "Undo the last message: revert its file changes and remove it from the conversation",
    handler: handle("undo", (ctx) => commands.undo(ctx)),
  })
  pi.registerCommand("redo", {
    description: "Bring back the message that /undo removed, with its file changes",
    handler: handle("redo", (ctx) => commands.redo(ctx)),
  })
  pi.registerCommand("diff", {
    description: "Show the files that /undo reverts",
    handler: handle("diff", (ctx) => commands.showChanges(ctx)),
  })
}

class Commands {
  private readonly pi: ExtensionAPI
  private readonly store: Store
  private readonly recorder: Recorder

  constructor(pi: ExtensionAPI, store: Store, recorder: Recorder) {
    this.pi = pi
    this.store = store
    this.recorder = recorder
  }

  /** Reverts the files that the agent changed after the last user message, and removes the message from the conversation. */
  async undo(ctx: ExtensionCommandContext): Promise<void> {
    const stopsAgent = !ctx.isIdle()
    let undo = await this.prepareUndo(ctx)
    if (!undo) {
      ctx.ui.notify("Nothing to undo", "info")
      return
    }
    if (undo.plan.steps.length > 0 && ctx.hasUI) {
      const question = `Undo "${shorten(undo.target.prompt, PROMPT_PREVIEW_LENGTH)}"?`
      if (!(await ctx.ui.confirm(question, undo.details))) {
        if (stopsAgent) ctx.ui.notify("Nothing is undone. The agent is stopped.", "info")
        return
      }
      // The files and the conversation can change while the question is open. The plan must be of this moment.
      const confirmedEntryId = undo.target.userEntryId
      undo = await this.prepareUndo(ctx)
      if (undo?.target.userEntryId !== confirmedEntryId) {
        ctx.ui.notify("The conversation changed in the meantime. Run /undo again.", "warning")
        return
      }
    }

    const { target, plan, details } = undo
    const leafId = this.holdPosition(ctx)
    if (!leafId) return
    const changes = await this.revertAndGoTo(ctx, plan, target.userEntryId, target.userEntryId)
    if (!changes) return
    this.pi.appendEntry(UNDONE_ENTRY, { v: 1, userEntryId: target.userEntryId, leafId, changes } satisfies UndoneData)

    const remarks = plan.steps.length > 0 ? "" : details
    ctx.ui.notify(describeUndo(target, changes.length) + (remarks ? `\n${remarks}` : ""), "info")
  }

  /** Makes the last undo not happen: the files get their state from before the undo, and the conversation comes back. */
  async redo(ctx: ExtensionCommandContext): Promise<void> {
    // The agent works only on a message that came after the last undo, and a new message ends redo.
    let redo = ctx.isIdle() ? await this.prepareRedo(ctx) : undefined
    if (!redo) {
      ctx.ui.notify("Nothing to redo", "info")
      return
    }
    const hasSurprise = redo.plan.skipped.length > 0 || redo.plan.steps.some((step) => step.changedLater)
    if (hasSurprise && ctx.hasUI) {
      const details = await this.describe(ctx, "redo", redo.plan)
      if (!(await ctx.ui.confirm("Redo?", details))) return
      const confirmedLeafId = redo.undone.leafId
      redo = ctx.isIdle() ? await this.prepareRedo(ctx) : undefined
      if (redo?.undone.leafId !== confirmedLeafId) {
        ctx.ui.notify("The conversation changed in the meantime. Run /redo again.", "warning")
        return
      }
    }

    const changes = await this.revertAndGoTo(ctx, redo.plan, redo.undone.leafId, redo.undone.userEntryId)
    if (!changes) return
    // pi continues from the last entry of the session file after a restart. This entry keeps the position.
    this.pi.appendEntry(ANCHOR_ENTRY, {})
    const files = changes.length > 0 ? ` and restored ${countFiles(changes.length)}` : ""
    ctx.ui.notify(`Brought the message back${files}.`, "info")
  }

  /** Shows what `/undo` reverts. It does not change anything and does not stop the agent. */
  async showChanges(ctx: ExtensionCommandContext): Promise<void> {
    await this.recorder.flush()
    const target = findUndoTarget(ctx.sessionManager.getBranch())
    if (!target) {
      ctx.ui.notify("Nothing to undo", "info")
      return
    }
    const plan = await planRevert(this.store, target.report.changes)
    const details = await this.describe(ctx, "undo", plan, target)
    const title = `Changes since "${shorten(target.prompt, PROMPT_PREVIEW_LENGTH)}":`
    ctx.ui.notify(details ? `${title}\n${details}` : `${title} no files`, "info")
  }

  /** Stops the agent, then plans the undo of the last user message. Returns `undefined` when there is no such message. */
  private async prepareUndo(
    ctx: ExtensionCommandContext,
  ): Promise<{ target: UndoTarget; plan: RevertPlan; details: string } | undefined> {
    if (!ctx.isIdle()) {
      ctx.abort()
      await ctx.waitForIdle()
    }
    await this.writeLastChanges(ctx)
    const target = findUndoTarget(ctx.sessionManager.getBranch())
    if (!target) return undefined
    const plan = await planRevert(this.store, target.report.changes)
    return { target, plan, details: await this.describe(ctx, "undo", plan, target) }
  }

  /** Plans the redo of the last undo. Returns `undefined` when there is no undo to take back. */
  private async prepareRedo(
    ctx: ExtensionCommandContext,
  ): Promise<{ undone: UndoneData; plan: RevertPlan } | undefined> {
    await this.writeLastChanges(ctx)
    const undone = findRedoTarget(ctx.sessionManager.getBranch())
    if (!undone || !ctx.sessionManager.getEntry(undone.leafId)) return undefined
    return { undone, plan: await planRevert(this.store, undone.changes) }
  }

  /** Writes the changes that are not in the session yet. A scan can still run: the status line says so after a moment. */
  private async writeLastChanges(ctx: ExtensionCommandContext): Promise<void> {
    const notice = setTimeout(
      () => ctx.ui.setStatus(STATUS_KEY, "pi-undo: waiting for a file scan"),
      SCAN_NOTICE_DELAY_MS,
    )
    try {
      await this.recorder.flush(true)
    } finally {
      clearTimeout(notice)
      ctx.ui.setStatus(STATUS_KEY, undefined)
    }
  }

  private async describe(
    ctx: ExtensionCommandContext,
    direction: "undo" | "redo",
    plan: RevertPlan,
    target?: UndoTarget,
  ): Promise<string> {
    const notes = [...(target?.report.notes ?? [])]
    if (target?.isLegacy) {
      notes.push("An older version of pi-undo recorded this message. Its file changes cannot be reverted.")
    }
    return describeRevert(this.store, {
      direction,
      plan,
      unsaved: target?.report.unsaved ?? [],
      notes,
      cwd: await canonicalPath(ctx.cwd),
    })
  }

  /**
   * Returns the entry that holds the current position of the conversation.
   * pi cannot go back to a position that a user message holds: it goes to
   * the entry before the message instead. An anchor entry takes the position then.
   */
  private holdPosition(ctx: ExtensionCommandContext): string | undefined {
    const leaf = ctx.sessionManager.getLeafEntry()
    const isMessageOfUser =
      leaf?.type === "custom_message" || (leaf?.type === "message" && leaf.message.role === "user")
    if (isMessageOfUser) this.pi.appendEntry(ANCHOR_ENTRY, {})
    return ctx.sessionManager.getLeafId() ?? undefined
  }

  /**
   * Reverts the files, then moves the conversation to the entry. When the
   * move fails, the files are put back. Returns the file changes that it
   * made, or `undefined` when it changed nothing.
   *
   * @param messageId The user message whose changes the revert takes back or brings back.
   *   Directories that are older than the message stay when they become empty.
   */
  private async revertAndGoTo(
    ctx: ExtensionCommandContext,
    plan: RevertPlan,
    entryId: string,
    messageId: string,
  ): Promise<FileChange[] | undefined> {
    const keptDirectories = [await canonicalPath(ctx.cwd), ...this.recorder.treeDirectories]
    const messageTime = Date.parse(ctx.sessionManager.getEntry(messageId)?.timestamp ?? "") || 0
    let changes: FileChange[]
    try {
      changes = await applyRevert(this.store, plan, keptDirectories, messageTime)
    } catch (error) {
      if (!(error instanceof RevertError)) throw error
      ctx.ui.notify(`The files could not be reverted. ${error.message} ${describeOutcome(error.damaged)}`, "error")
      return undefined
    }

    const problem = await goTo(ctx, entryId)
    if (problem === undefined) return changes
    const damaged = await revertChanges(this.store, changes, keptDirectories, messageTime)
    ctx.ui.notify(`The conversation could not move (${problem}). ${describeOutcome(damaged)}`, "error")
    return undefined
  }
}

/** Moves the conversation to the entry. Returns the problem when the move did not happen. */
async function goTo(ctx: ExtensionCommandContext, entryId: string): Promise<string | undefined> {
  try {
    const result = await ctx.navigateTree(entryId, { summarize: false })
    return result.cancelled ? "it was cancelled" : undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function describeUndo(target: UndoTarget, fileCount: number): string {
  const files = fileCount > 0 ? ` and reverted ${countFiles(fileCount)}` : ""
  const images =
    target.imageCount > 0
      ? ` ${target.imageCount === 1 ? "Its image is" : `Its ${target.imageCount} images are`} not back in the editor.`
      : ""
  return `Removed the last message${files}. /redo brings it back.${images}`
}

/** Says what a failed undo or redo left behind. `damaged` are the files that could not be put back. */
function describeOutcome(damaged: readonly string[]): string {
  if (damaged.length === 0) return "Nothing changed."
  return `The conversation did not change. These files could not be put back, check them: ${damaged.join(", ")}`
}
