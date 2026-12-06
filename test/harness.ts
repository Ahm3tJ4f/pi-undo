import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent"

/**
 * A small copy of the parts of pi that pi-undo uses: the session tree, the
 * events of a run, and the commands. Tests drive the real extension with it.
 */

type Handler = (event: unknown, ctx: ExtensionCommandContext) => Promise<unknown> | unknown

/** One tool call of a turn: its name, its input, and what the tool does. */
export interface ToolCall {
  name: string
  input: Record<string, unknown>
  run: () => void | Promise<void>
  /** Set for a tool that was stopped: it runs, but pi sends no `tool_result` event for it. */
  stopped?: boolean
}

/** One step of a run: an assistant turn with tool calls, or a text for a user message that arrives between two turns. */
export type Step = ToolCall[] | string

export interface Notification {
  message: string
  type: string
}

export class FakePi {
  readonly entries: SessionEntry[] = []
  readonly notifications: Notification[] = []
  /** The questions that `confirm` showed. */
  readonly questions: string[] = []
  /** The answer of the next `confirm` calls. */
  confirmAnswer = true
  /** Set to make `navigateTree` fail one time. */
  navigationError: string | undefined
  editorText = ""
  leafId: string | null = null
  idle = true
  hasUI = true
  /** How many times the extension aborted the agent. */
  aborts = 0
  /** The text that the extension shows in the status line, if there is one. */
  status: string | undefined
  /** The tools that pi knows, with the annotations of their authors. */
  readonly tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] = []
  private isAborting = false
  /** Ends when the run of the current user message ends. */
  private runEnd: Promise<void> | undefined

  readonly cwd: string
  /** The directory of the session files. It is empty for a session that is only in memory. */
  sessionDir: string
  readonly sessionId = `session-${randomBytes(4).toString("hex")}`
  sessionFile: string | undefined
  parentSession: string | undefined
  private readonly handlers = new Map<string, Handler[]>()
  private readonly commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>()
  private nextToolCall = 0

  constructor(cwd: string) {
    this.cwd = cwd
    this.sessionDir = path.join(cwd, ".sessions-not-here")
  }

  /** The object that the extension factory receives. */
  get api(): ExtensionAPI {
    const api = {
      on: (event: string, handler: Handler) => {
        this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler])
      },
      registerCommand: (
        name: string,
        options: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
      ) => {
        this.commands.set(name, options.handler)
      },
      appendEntry: (customType: string, data: unknown) => {
        this.append({ type: "custom", customType, data })
      },
      getAllTools: () => this.tools,
    }
    return api as unknown as ExtensionAPI
  }

  get ctx(): ExtensionCommandContext {
    const ctx = {
      cwd: this.cwd,
      hasUI: this.hasUI,
      ui: {
        confirm: async (title: string, message: string) => {
          this.questions.push(`${title}\n${message}`)
          return this.confirmAnswer
        },
        notify: (message: string, type = "info") => {
          this.notifications.push({ message, type })
        },
        setStatus: (_key: string, text: string | undefined) => {
          this.status = text
        },
      },
      sessionManager: {
        getSessionId: () => this.sessionId,
        getSessionFile: () => this.sessionFile,
        getSessionDir: () => this.sessionDir,
        getHeader: () => ({ type: "session", id: this.sessionId, parentSession: this.parentSession }),
        getEntries: () => [...this.entries],
        getEntry: (id: string) => this.entries.find((entry) => entry.id === id),
        getLeafId: () => this.leafId,
        getLeafEntry: () => this.entries.find((entry) => entry.id === this.leafId),
        getBranch: () => this.branch(),
      },
      isIdle: () => this.idle,
      abort: () => {
        this.aborts += 1
        this.isAborting = true
      },
      waitForIdle: async () => this.runEnd ?? this.finishAbort(),
      navigateTree: async (targetId: string) => this.navigateTree(targetId),
    }
    return ctx as unknown as ExtensionCommandContext
  }

  /** The entries from the start of the session to the current position. */
  branch(): SessionEntry[] {
    const branch: SessionEntry[] = []
    let id = this.leafId
    while (id) {
      const entry = this.entries.find((candidate) => candidate.id === id)
      if (!entry) break
      branch.unshift(entry)
      id = entry.parentId
    }
    return branch
  }

  /** The custom entries of one type on the current branch. */
  customEntries<T>(customType: string): T[] {
    return this.branch().flatMap((entry) =>
      entry.type === "custom" && entry.customType === customType ? [entry.data as T] : [],
    )
  }

  /** The texts of the user messages on the current branch. */
  userMessages(): string[] {
    return this.branch().flatMap((entry) =>
      entry.type === "message" && entry.message.role === "user" ? [textOf(entry.message.content)] : [],
    )
  }

  async emit(event: string, payload: Record<string, unknown> = {}): Promise<void> {
    for (const handler of this.handlers.get(event) ?? []) await handler({ type: event, ...payload }, this.ctx)
  }

  async start(): Promise<void> {
    this.append({ type: "model_change", provider: "test", modelId: "test" })
    await this.emit("session_start", { reason: "startup" })
  }

  /**
   * Runs one user message: the agent answers with one turn for each list of tool calls.
   * A text instead of a list is a user message that arrives between two turns (a steering message).
   */
  async prompt(text: string, ...steps: Step[]): Promise<void> {
    let endRun = () => {}
    this.runEnd = new Promise((resolve) => {
      endRun = resolve
    })
    await this.emit("before_agent_start", { prompt: text })
    this.idle = false
    this.appendUserMessage(text)
    for (const step of steps) {
      if (typeof step === "string") this.appendUserMessage(step)
      else await this.turn(step)
      // Like pi, an abort ends the run after the turn that it stopped.
      if (this.isAborting) break
    }
    const aborted = this.isAborting
    if (!aborted) await this.turn([])
    this.isAborting = false
    this.idle = true
    await this.emit("agent_settled", { aborted })
    this.runEnd = undefined
    endRun()
  }

  /** One assistant message with tool calls. Like pi, all `tool_call` handlers run before the first tool. */
  async turn(calls: ToolCall[]): Promise<void> {
    this.append({ type: "message", message: { role: "assistant", content: [], timestamp: Date.now() } })
    const ids = calls.map(() => `call-${this.nextToolCall++}`)
    for (const [index, call] of calls.entries()) {
      await this.emit("tool_call", { toolName: call.name, toolCallId: ids[index], input: call.input })
    }
    for (const [index, call] of calls.entries()) {
      await call.run()
      if (call.stopped) continue
      await this.emit("tool_result", { toolName: call.name, toolCallId: ids[index], input: call.input, isError: false })
    }
    for (const id of ids) {
      this.append({
        type: "message",
        message: { role: "toolResult", toolCallId: id, content: [], timestamp: Date.now() },
      })
    }
    await this.emit("turn_end", {})
  }

  /** Starts like pi does after a restart: with the entries and the position of the session that ended. */
  async resumeFrom(previous: FakePi): Promise<void> {
    this.entries.push(...previous.entries.map((entry) => structuredClone(entry)))
    this.leafId = previous.leafId
    await this.emit("session_start", { reason: "resume" })
  }

  /** Adds an entry of a custom type, for example one that an older version wrote. */
  appendCustomEntry(customType: string, data: unknown): void {
    this.append({ type: "custom", customType, data })
  }

  async command(name: string): Promise<void> {
    const handler = this.commands.get(name)
    if (!handler) throw new Error(`no command /${name}`)
    await handler("", this.ctx)
  }

  lastNotification(): string {
    return this.notifications.at(-1)?.message ?? ""
  }

  /** Adds a message that an extension sends into the conversation, for example the notice of a finished subagent. */
  appendCustomMessage(text: string): void {
    this.append({ type: "custom_message", customType: "test/notice", content: text, display: true })
  }

  /** Like pi, the content of a user message is a list of parts. */
  private appendUserMessage(text: string): void {
    const content = [{ type: "text", text }]
    this.append({ type: "message", message: { role: "user", content, timestamp: Date.now() } })
  }

  /** Like pi after an abort: the turn and the run end, and their events fire, before the session is idle. */
  private async finishAbort(): Promise<void> {
    if (!this.isAborting) return
    this.isAborting = false
    await this.emit("turn_end", {})
    this.idle = true
    await this.emit("agent_settled", { aborted: true })
  }

  private append(fields: Record<string, unknown>): void {
    const id = randomBytes(4).toString("hex")
    const entry = { id, parentId: this.leafId, timestamp: new Date().toISOString(), ...fields }
    this.entries.push(entry as unknown as SessionEntry)
    this.leafId = id
  }

  /**
   * The rules of pi: nothing happens when the target is the current position.
   * A message of the user (or of an extension) gives its text to the editor,
   * and the position moves to the entry before it.
   */
  private navigateTree(targetId: string): { cancelled: boolean } {
    if (this.navigationError) {
      const message = this.navigationError
      this.navigationError = undefined
      throw new Error(message)
    }
    if (!this.idle) throw new Error("Wait for the current response to finish before navigating the session tree.")
    if (targetId === this.leafId) return { cancelled: false }
    const target = this.entries.find((entry) => entry.id === targetId)
    if (!target) throw new Error(`Entry ${targetId} not found`)
    const editorText =
      target.type === "custom_message"
        ? textOf(target.content)
        : target.type === "message" && target.message.role === "user"
          ? textOf(target.message.content)
          : undefined
    if (editorText === undefined) {
      this.leafId = targetId
    } else {
      this.leafId = target.parentId
      if (this.editorText === "") this.editorText = editorText
    }
    return { cancelled: false }
  }
}

/** The text of a message content: a string, or a list of parts with texts and images. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((part: { type?: string; text?: string }) => (part.type === "text" ? [part.text ?? ""] : []))
    .join("\n")
}

/** A project directory and a data directory for one test. `PI_UNDO_DIR` points at the data directory. */
export interface Sandbox {
  /** The project directory, with symbolic links resolved. */
  project: string
  dataDir: string
  /** The agent directory of pi, where `pi-undo.json` is. Tests never read the real one. */
  agentDir: string
  remove: () => void
}

export function createSandbox(options: { git?: boolean } = {}): Sandbox {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-undo-test-")))
  const project = path.join(base, "project")
  const dataDir = path.join(base, "data")
  const agentDir = path.join(base, "agent")
  mkdirSync(project)
  mkdirSync(agentDir)
  process.env.PI_UNDO_DIR = dataDir
  process.env.PI_CODING_AGENT_DIR = agentDir
  if (options.git) {
    runGit(project, "init", "-q")
    runGit(project, "config", "user.email", "test@example.com")
    runGit(project, "config", "user.name", "Test")
    runGit(project, "config", "commit.gpgsign", "false")
  }
  return { project, dataDir, agentDir, remove: () => rmSync(base, { recursive: true, force: true }) }
}

export function runGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}
