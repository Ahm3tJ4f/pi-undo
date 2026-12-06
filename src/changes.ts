import { type ChangeReport, sameState, type TimedChange } from "./types.ts"

/**
 * The current time in milliseconds, for the times of a change. Unlike
 * `Date.now()`, it never goes back while the process runs, and two calls
 * do not give the same value. The order of the times decides how changes
 * of one file combine.
 */
export function timestamp(): number {
  return performance.timeOrigin + performance.now()
}

/**
 * Collects what the agent changed: file changes, files that were not saved,
 * and notes for the user.
 *
 * Two changes of one file become one change. It keeps the state that was
 * read first as `before` and the state that was read last as `after`. The
 * times decide, not the order of the calls. Thus a scan that covers a long
 * time and a file tool that ran in that time give the correct result together.
 */
export class ChangeLog {
  private readonly changes = new Map<string, TimedChange>()
  private readonly unsaved = new Set<string>()
  private readonly notes = new Set<string>()

  get isEmpty(): boolean {
    return this.changes.size === 0 && this.unsaved.size === 0 && this.notes.size === 0
  }

  add(change: TimedChange): void {
    const known = this.changes.get(change.path)
    if (!known) {
      this.changes.set(change.path, change)
      return
    }
    const first = change.capturedAt < known.capturedAt ? change : known
    const last = change.observedAt >= known.observedAt ? change : known
    this.changes.set(change.path, {
      path: change.path,
      before: first.before,
      capturedAt: first.capturedAt,
      after: last.after,
      observedAt: last.observedAt,
    })
  }

  addUnsaved(file: string): void {
    this.unsaved.add(file)
  }

  addNote(note: string): void {
    this.notes.add(note)
  }

  merge(report: ChangeReport): void {
    for (const change of report.changes) this.add(change)
    for (const file of report.unsaved ?? []) this.unsaved.add(file)
    for (const note of report.notes ?? []) this.notes.add(note)
  }

  /**
   * The content as one report. Two kinds of files have no change in it:
   * a file that has its first state again at the end, and a file with
   * content that was not saved. An undo cannot give the second kind its
   * old content, so it must not write the file at all.
   */
  report(): ChangeReport {
    const changes = [...this.changes.values()].filter(
      (change) => !this.unsaved.has(change.path) && !sameState(change.before, change.after),
    )
    return {
      changes,
      ...(this.unsaved.size > 0 ? { unsaved: [...this.unsaved] } : {}),
      ...(this.notes.size > 0 ? { notes: [...this.notes] } : {}),
    }
  }

  clear(): void {
    this.changes.clear()
    this.unsaved.clear()
    this.notes.clear()
  }
}

/** Combines reports into one report with one change for each file. */
export function combineReports(reports: readonly ChangeReport[]): ChangeReport {
  const log = new ChangeLog()
  for (const report of reports) log.merge(report)
  return log.report()
}
