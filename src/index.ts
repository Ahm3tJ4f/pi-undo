import path from "node:path"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { cleanupIfDue } from "./cleanup.ts"
import { registerCommands } from "./commands.ts"
import { BUILT_IN_EXCLUDES, dataDir, loadConfig } from "./config.ts"
import { Inbox } from "./inbox.ts"
import { logError } from "./log.ts"
import { Recorder } from "./recorder.ts"
import { RootFinder } from "./roots.ts"
import { Store } from "./store.ts"

/**
 * pi-undo: `/undo` and `/redo` for the pi coding agent.
 *
 * While the agent works, a `Recorder` writes the files that it changes into
 * the session. `/undo` reads these entries, reverts the files, and moves the
 * conversation back to the point before the last user message.
 */
export default function piUndo(pi: ExtensionAPI): void {
  const config = loadConfig()
  const excludes = [...BUILT_IN_EXCLUDES, ...config.exclude]
  const store = new Store(dataDir(), excludes)
  const recorder = new Recorder(pi, store, new RootFinder(excludes), new Inbox(path.join(store.dir, "inbox")))

  pi.on(
    "session_start",
    quietly("start", async (_event, ctx) => {
      await recorder.start(ctx)
      void cleanupIfDue(store, { retentionDays: config.retentionDays })
    }),
  )
  pi.on(
    "tool_call",
    quietly("before a tool call", (event, ctx) => recorder.beforeTool(event, ctx)),
  )
  pi.on(
    "tool_result",
    quietly("after a tool call", (event) => recorder.afterTool(event)),
  )
  pi.on(
    "turn_end",
    quietly("end of a turn", () => recorder.endTurn()),
  )
  // pi can stop a run without the end event of its last turn. The end of the run closes that turn.
  pi.on(
    "agent_settled",
    quietly("after a run", () => recorder.endTurn()),
  )
  // Subagents can change files while this session waits. What they report before the next message belongs to the last message.
  pi.on(
    "before_agent_start",
    quietly("before a run", () => recorder.endTurn()),
  )
  pi.on(
    "session_shutdown",
    quietly("shutdown", () => recorder.stop()),
  )

  registerCommands(pi, store, recorder)
}

/**
 * Wraps an event handler so that it never throws. pi shows an error for a
 * handler that throws, and it blocks the tool when the handler of
 * `tool_call` throws. An error of pi-undo must do neither: it goes to the log.
 */
function quietly<E>(
  task: string,
  handler: (event: E, ctx: ExtensionContext) => Promise<void>,
): (event: E, ctx: ExtensionContext) => Promise<void> {
  return async (event, ctx) => {
    try {
      await handler(event, ctx)
    } catch (error) {
      logError(task, error)
    }
  }
}
