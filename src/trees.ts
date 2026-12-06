import { setTimeout as sleep } from "node:timers/promises"
import { Baseline } from "./baseline.ts"
import { ChangeLog, timestamp } from "./changes.ts"
import { LIMITS } from "./config.ts"
import { shortPath } from "./files.ts"
import { logError } from "./log.ts"
import type { Root, RootFinder } from "./roots.ts"
import type { Store } from "./store.ts"
import type { ChangeReport } from "./types.ts"

/**
 * The longest time that the agent waits for one group of scans. A scan that
 * needs more time continues in the background, and its result is reported later.
 */
const SCAN_BUDGET_MS = 3_000

/**
 * The directory trees that one session scans for the changes of shell commands.
 *
 * The first tree is the one where pi runs. Other git working trees join it
 * when the agent works in them. Only a limited number of trees is scanned.
 */
export class ScannedTrees {
  private readonly store: Store
  private readonly finder: RootFinder
  private readonly instanceId: string
  private readonly skippedDirs: readonly string[]
  /** By directory. The tree that was used least recently comes first. */
  private readonly baselines = new Map<string, Baseline>()
  /** What finished scans found and `take` did not return yet. */
  private readonly found = new ChangeLog()
  /** Ends when no scan runs. */
  private running: Promise<void> = Promise.resolve()
  private sessionDir: string | undefined
  /** Set when pi runs in a large directory without git, which is not scanned. */
  private unscannedCwd: string | undefined
  /** The time of the last `sync`. The states before the changes of a `collect` are from this time. */
  private syncedAt = 0
  /** True when a scan did not finish in time since the last `collect`. Changes can be missing then. */
  private wasSlow = false
  /** True between a `sync` and the `collect` that reports what changed after it. */
  private awaitsCollect = false

  constructor(store: Store, finder: RootFinder, instanceId: string, skippedDirs: readonly string[]) {
    this.store = store
    this.finder = finder
    this.instanceId = instanceId
    this.skippedDirs = skippedDirs
  }

  /** The directories of the scanned trees. */
  get directories(): string[] {
    return [...this.baselines.keys()]
  }

  /** Finds the tree where pi runs and starts its first scan in the background. */
  open(cwd: string): void {
    void this.track(this.openSessionTree(cwd))
  }

  /** Adds the git working tree that contains the directory, when there is one. */
  async include(directory: string): Promise<void> {
    const root = await this.finder.gitRootOf(directory)
    if (!root) return
    const isNew = !this.baselines.has(root.dir)
    const baseline = this.use(root)
    if (isNew && !(await withinBudget(this.track(baseline.sync())))) this.wasSlow = true
  }

  /** Brings all trees up to date, so that the next `collect` reports only what changes from now on. */
  async sync(): Promise<void> {
    const wasReady = await withinBudget(this.running)
    await this.includeNestedRepositories()
    const isSynced = await withinBudget(this.track(Promise.all(this.all().map((baseline) => baseline.sync()))))
    if (!wasReady || !isSynced) this.wasSlow = true
    this.syncedAt = timestamp()
    this.awaitsCollect = true
  }

  /**
   * Scans the trees and returns what changed since the last `sync`. A slow scan reports with a later `take`.
   *
   * @param shellRan A shell command ran since the last `sync`. Then the report has notes about the changes that scans can miss.
   */
  async collect(shellRan: boolean): Promise<ChangeReport> {
    this.awaitsCollect = false
    const scans = this.all().map((baseline) => this.collectFrom(baseline, this.syncedAt, shellRan))
    const finished = await withinBudget(this.track(Promise.all(scans)))
    if (shellRan) {
      if (!finished || this.wasSlow)
        this.found.addNote("A scan was slow. Some changes of shell commands can be missing.")
      for (const note of this.untrackedNotes()) this.found.addNote(note)
    }
    this.wasSlow = false
    return this.take()
  }

  /** Returns what finished scans found since the last call. */
  take(): ChangeReport {
    const report = this.found.report()
    this.found.clear()
    return report
  }

  /** Waits until no scan runs. */
  async settle(): Promise<void> {
    await this.running
  }

  /** Gives the indexes to future sessions. */
  async close(): Promise<void> {
    await withinBudget(Promise.all(this.all().map((baseline) => baseline.close())))
    this.baselines.clear()
  }

  private async openSessionTree(cwd: string): Promise<void> {
    const root = await this.finder.sessionRoot(cwd)
    if (!root) {
      this.unscannedCwd = cwd
      return
    }
    this.sessionDir = root.dir
    await this.use(root).sync()
  }

  private async collectFrom(baseline: Baseline, capturedAt: number, shellRan: boolean): Promise<void> {
    const result = await baseline.collect()
    const observedAt = timestamp()
    for (const change of result.changes) this.found.add({ ...change, capturedAt, observedAt })
    for (const file of result.unsaved) this.found.addUnsaved(file)
    if (!result.complete && shellRan) {
      this.found.addNote(
        `pi-undo lost track of ${shortPath(baseline.root.dir)} for one step. Some changes of shell commands can be missing.`,
      )
    }
  }

  /** Sentences about the places where the changes of shell commands are not tracked. */
  private untrackedNotes(): string[] {
    const notes: string[] = []
    if (this.unscannedCwd) {
      notes.push(
        `Shell commands ran in ${shortPath(this.unscannedCwd)}, a large directory without git. ` +
          "pi-undo does not scan it. There, it tracks only the files that the commands name.",
      )
    }
    for (const baseline of this.all()) {
      if (!baseline.disabledReason) continue
      const directory = shortPath(baseline.root.dir)
      notes.push(`Shell commands ran in ${directory}, which pi-undo does not scan: ${baseline.disabledReason}.`)
    }
    return notes
  }

  /** A scan does not look into a git repository inside its tree. Such a repository becomes a tree of its own. */
  private async includeNestedRepositories(): Promise<void> {
    const nested = this.all().flatMap((baseline) => baseline.nestedRepositories)
    const unknown = nested.filter((directory) => !this.baselines.has(directory))
    const free = Math.max(0, LIMITS.maxRoots - this.baselines.size)
    await Promise.all(unknown.slice(0, free).map((directory) => this.include(directory)))
  }

  /** Returns the baseline of the tree. A new tree can push out the tree that was used least recently. */
  private use(root: Root): Baseline {
    const known = this.baselines.get(root.dir)
    if (known) {
      this.baselines.delete(root.dir)
      this.baselines.set(root.dir, known)
      return known
    }
    const baseline = new Baseline(this.store, root, this.instanceId, this.skippedDirs)
    this.baselines.set(root.dir, baseline)
    if (this.baselines.size > LIMITS.maxRoots) this.dropLeastRecentlyUsed()
    return baseline
  }

  private dropLeastRecentlyUsed(): void {
    for (const [directory, baseline] of this.baselines) {
      if (directory === this.sessionDir) continue
      this.baselines.delete(directory)
      // The tree can have changes that the next `collect` would report. They are collected now.
      const lastScan = this.awaitsCollect ? this.collectFrom(baseline, this.syncedAt, false) : Promise.resolve()
      void this.track(lastScan.finally(() => baseline.close()))
      return
    }
  }

  private all(): Baseline[] {
    return [...this.baselines.values()]
  }

  /** Makes `settle` wait for the work. Errors of the work go to the log. */
  private track<T>(work: Promise<T>): Promise<T | undefined> {
    const safe = work.catch((error: unknown) => {
      logError("scan", error)
      return undefined
    })
    this.running = Promise.all([this.running, safe]).then(() => undefined)
    return safe
  }
}

/** Waits for the work, but not longer than the scan budget. Returns false when the work still runs. */
async function withinBudget(work: Promise<unknown>): Promise<boolean> {
  const timer = new AbortController()
  const finished = work.then(
    () => true,
    () => true,
  )
  const expired = sleep(SCAN_BUDGET_MS, false, { signal: timer.signal }).catch(() => false)
  const result = await Promise.race([finished, expired])
  timer.abort()
  return result
}
