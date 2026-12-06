import { spawn } from "node:child_process"

export interface GitOptions {
  /** Directory that git runs in. */
  cwd?: string
  /** Environment for git. Use `userGitEnv()` or `Store.gitEnv()`. */
  env: NodeJS.ProcessEnv
  /** Written to git's stdin. */
  input?: string | Buffer
  /** git is killed after this time. Default: 60 seconds. */
  timeoutMs?: number
  /** Exit codes that are not errors. Default: only 0. */
  okCodes?: readonly number[]
}

export class GitError extends Error {
  readonly code: number

  constructor(args: readonly string[], code: number, errorText: string) {
    super(`git ${args[0] ?? ""} failed (${code}): ${errorText.trim() || "no error text"}`)
    this.name = "GitError"
    this.code = code
  }
}

const DEFAULT_TIMEOUT_MS = 60_000
const SPAWN_FAILED = 127

/** The `code` of a `GitError` when git ran longer than the timeout. */
export const GIT_TIMED_OUT = 124
/** The `code` of a `GitError` when a signal stopped git, for example SIGBUS when a file got shorter while git read it. */
const KILLED_BY_SIGNAL = 128

/** Runs git without a shell and returns its stdout. Throws `GitError` when git fails. */
export function git(args: readonly string[], options: GitOptions): Promise<Buffer> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const okCodes = options.okCodes ?? [0]

  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(new GitError(args, SPAWN_FAILED, error.message))
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      const errorText = Buffer.concat(stderr).toString("utf8")
      if (timedOut) reject(new GitError(args, GIT_TIMED_OUT, `timed out after ${timeoutMs} ms`))
      else if (signal) reject(new GitError(args, KILLED_BY_SIGNAL, `${errorText}stopped by ${signal}`))
      else if (!okCodes.includes(code ?? 1)) reject(new GitError(args, code ?? 1, errorText))
      else resolve(Buffer.concat(stdout))
    })
    // git can exit before it reads all of its input. That is not our error.
    child.stdin.on("error", () => {})
    child.stdin.end(options.input ?? "")
  })
}

/**
 * The environment for git commands in the user's own repository.
 * Variables that point git at another repository are removed: pi can be
 * started from a git hook that sets them.
 */
export function userGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("GIT_")) env[name] = value
  }
  env.GIT_TERMINAL_PROMPT = "0"
  env.GIT_OPTIONAL_LOCKS = "0"
  return env
}

/** Splits NUL-separated git output into its parts. */
export function splitNul(output: Buffer): string[] {
  return output.toString("utf8").split("\0").filter(Boolean)
}
