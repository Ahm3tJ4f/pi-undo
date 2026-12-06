import { appendFile, mkdir, open, stat } from "node:fs/promises"
import path from "node:path"
import { isMissing } from "./files.ts"
import type { ChangeReport } from "./types.ts"

/** The reports that an inbox read returned, and the place to continue from. */
export interface InboxRead {
  reports: ChangeReport[]
  offset: number
}

/**
 * Carries file changes from subagents to the session that started them.
 *
 * A subagent is a pi session of its own, in the same or in another process.
 * It records its changes for its own session and also adds them to the
 * inbox of the top session. The top session reads its inbox and stores the
 * changes with the user message that is current at that time. Thus one
 * `/undo` also reverts the work of the subagents.
 *
 * An inbox is one file for each session, with one JSON report on each line.
 */
export class Inbox {
  private readonly directory: string

  constructor(directory: string) {
    this.directory = directory
  }

  async append(sessionId: string, report: ChangeReport): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    await appendFile(this.fileOf(sessionId), `${JSON.stringify(report)}\n`)
  }

  /** The number of bytes in the inbox of the session. */
  async size(sessionId: string): Promise<number> {
    try {
      return (await stat(this.fileOf(sessionId))).size
    } catch (error) {
      if (isMissing(error)) return 0
      throw error
    }
  }

  /** Reads the complete lines after `offset`. */
  async read(sessionId: string, offset: number): Promise<InboxRead> {
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await open(this.fileOf(sessionId), "r")
    } catch (error) {
      if (isMissing(error)) return { reports: [], offset }
      throw error
    }
    try {
      const { size } = await handle.stat()
      // A smaller file is a new file: cleanup removed the old one.
      const start = size < offset ? 0 : offset
      if (size === start) return { reports: [], offset: start }

      const buffer = Buffer.alloc(size - start)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
      const complete = buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1
      const lines = buffer.toString("utf8", 0, complete).split("\n").filter(Boolean)
      return { reports: lines.flatMap(parseReport), offset: start + complete }
    } finally {
      await handle.close()
    }
  }

  private fileOf(sessionId: string): string {
    return path.join(this.directory, `${sessionId.replace(/[^\w-]/g, "_")}.jsonl`)
  }
}

function parseReport(line: string): ChangeReport[] {
  try {
    const report = JSON.parse(line) as ChangeReport
    return Array.isArray(report.changes) ? [report] : []
  } catch {
    return []
  }
}

const MAX_NESTING = 8
/** A session header is one short line. A session file can have many megabytes. */
const HEADER_READ_BYTES = 64 * 1024

/**
 * Returns the id of the top session when this session is a pi subagent, at
 * any depth. Returns `undefined` for a session that the user started.
 *
 * pi-subagents keeps the session file of a subagent in a directory with the
 * name of the parent's session file. A fork also has a parent session, but
 * its file is not in that directory, so a fork is not a subagent.
 */
export async function findTopSessionId(
  sessionFile: string | undefined,
  parentSessionFile: string | undefined,
): Promise<string | undefined> {
  let topSessionId: string | undefined
  let child = sessionFile
  let parent = parentSessionFile
  for (let depth = 0; depth < MAX_NESTING && child && parent; depth += 1) {
    if (!child.startsWith(parent.replace(/\.jsonl$/, "") + path.sep)) break
    const header = await readSessionHeader(parent)
    if (!header) break
    topSessionId = header.id
    child = parent
    parent = header.parentSession
  }
  // pi-subagents also names the top session in the environment of its runner process.
  return topSessionId ?? (process.env.PI_SUBAGENT_CHILD === "1" ? process.env.PI_SUBAGENT_PARENT_SESSION : undefined)
}

async function readSessionHeader(sessionFile: string): Promise<{ id: string; parentSession?: string } | undefined> {
  try {
    const header = JSON.parse(await readFirstLine(sessionFile)) as {
      type?: string
      id?: string
      parentSession?: string
    }
    if (header.type !== "session" || typeof header.id !== "string") return undefined
    return { id: header.id, ...(header.parentSession ? { parentSession: header.parentSession } : {}) }
  } catch {
    return undefined
  }
}

async function readFirstLine(file: string): Promise<string> {
  const handle = await open(file, "r")
  try {
    const buffer = Buffer.alloc(HEADER_READ_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0] ?? ""
  } finally {
    await handle.close()
  }
}
