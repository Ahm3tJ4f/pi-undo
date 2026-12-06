import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { ChangeLog, combineReports } from "../src/changes.ts"
import type { FileMode, FileState, TimedChange } from "../src/types.ts"

function state(blob: string, mode: FileMode = "100644"): FileState {
  return { blob, mode }
}

function change(
  file: string,
  before: FileState,
  after: FileState,
  capturedAt: number,
  observedAt: number,
): TimedChange {
  return { path: file, before, after, capturedAt, observedAt }
}

describe("ChangeLog", () => {
  test("a new log is empty and its report has no changes", () => {
    const log = new ChangeLog()
    assert.equal(log.isEmpty, true)
    assert.deepEqual(log.report(), { changes: [] })
  })

  test("one change is reported as it is", () => {
    const log = new ChangeLog()
    const one = change("/p/a.txt", null, state("b1"), 10, 20)
    log.add(one)
    assert.equal(log.isEmpty, false)
    assert.deepEqual(log.report().changes, [one])
  })

  test("two changes of one file keep the earliest before and the latest after", () => {
    const log = new ChangeLog()
    log.add(change("/p/a.txt", state("v1"), state("v2"), 10, 20))
    log.add(change("/p/a.txt", state("v2"), state("v3"), 30, 40))
    assert.deepEqual(log.report().changes, [
      { path: "/p/a.txt", before: state("v1"), capturedAt: 10, after: state("v3"), observedAt: 40 },
    ])
  })

  test("the order of the add calls does not change the result", () => {
    const early = change("/p/a.txt", state("v1"), state("v2"), 10, 20)
    const late = change("/p/a.txt", state("v2"), state("v3"), 30, 40)

    const forward = new ChangeLog()
    forward.add(early)
    forward.add(late)
    const backward = new ChangeLog()
    backward.add(late)
    backward.add(early)

    assert.deepEqual(backward.report(), forward.report())
    assert.equal(backward.report().changes[0]?.before?.blob, "v1")
    assert.equal(backward.report().changes[0]?.after?.blob, "v3")
  })

  test("a change that covers a long time and a change inside that time give one correct change", () => {
    const log = new ChangeLog()
    log.add(change("/p/a.txt", state("v1"), state("v3"), 10, 100))
    log.add(change("/p/a.txt", state("v2"), state("v3"), 50, 60))
    assert.deepEqual(log.report().changes, [
      { path: "/p/a.txt", before: state("v1"), capturedAt: 10, after: state("v3"), observedAt: 100 },
    ])
  })

  test("a file that was created and then deleted is left out of the report", () => {
    const log = new ChangeLog()
    log.add(change("/p/a.txt", null, state("v1"), 10, 20))
    log.add(change("/p/a.txt", state("v1"), null, 30, 40))
    assert.deepEqual(log.report().changes, [])
  })

  test("a file that returns to its first state is left out of the report", () => {
    const log = new ChangeLog()
    log.add(change("/p/a.txt", state("v1"), state("v2"), 10, 20))
    log.add(change("/p/a.txt", state("v2"), state("v1"), 30, 40))
    log.add(change("/p/b.txt", null, state("n1"), 10, 20))
    assert.deepEqual(
      log.report().changes.map((item) => item.path),
      ["/p/b.txt"],
    )
  })

  test("a change of the mode alone is a change", () => {
    const log = new ChangeLog()
    log.add(change("/p/run.sh", state("v1", "100644"), state("v1", "100755"), 10, 20))
    assert.equal(log.report().changes.length, 1)
  })

  test("different files stay separate changes", () => {
    const log = new ChangeLog()
    log.add(change("/p/a.txt", null, state("a"), 10, 20))
    log.add(change("/p/b.txt", null, state("b"), 10, 20))
    assert.deepEqual(
      log
        .report()
        .changes.map((item) => item.path)
        .sort(),
      ["/p/a.txt", "/p/b.txt"],
    )
  })

  test("unsaved files are listed once", () => {
    const log = new ChangeLog()
    log.addUnsaved("/p/big.bin")
    log.addUnsaved("/p/big.bin")
    log.addUnsaved("/p/other.bin")
    assert.deepEqual(log.report().unsaved, ["/p/big.bin", "/p/other.bin"])
  })

  test("notes are listed once", () => {
    const log = new ChangeLog()
    log.addNote("One note.")
    log.addNote("One note.")
    log.addNote("Another note.")
    assert.deepEqual(log.report().notes, ["One note.", "Another note."])
  })

  test("a report has no unsaved and notes keys when there are none", () => {
    const log = new ChangeLog()
    log.add(change("/p/a.txt", null, state("a"), 10, 20))
    assert.deepEqual(Object.keys(log.report()), ["changes"])
  })

  test("a log with only an unsaved file or only a note is not empty", () => {
    const withUnsaved = new ChangeLog()
    withUnsaved.addUnsaved("/p/big.bin")
    assert.equal(withUnsaved.isEmpty, false)

    const withNote = new ChangeLog()
    withNote.addNote("A note.")
    assert.equal(withNote.isEmpty, false)
  })

  test("a log whose only change returned to its first state is not empty but reports no changes", () => {
    const log = new ChangeLog()
    log.add(change("/p/a.txt", state("v1"), state("v1"), 10, 20))
    assert.equal(log.isEmpty, false)
    assert.deepEqual(log.report().changes, [])
  })

  test("merge adds the changes, unsaved files and notes of a report", () => {
    const log = new ChangeLog()
    log.addUnsaved("/p/big.bin")
    log.merge({
      changes: [change("/p/a.txt", null, state("a"), 10, 20)],
      unsaved: ["/p/big.bin", "/p/huge.bin"],
      notes: ["A note."],
    })
    const report = log.report()
    assert.equal(report.changes.length, 1)
    assert.deepEqual(report.unsaved, ["/p/big.bin", "/p/huge.bin"])
    assert.deepEqual(report.notes, ["A note."])
  })

  test("clear removes everything", () => {
    const log = new ChangeLog()
    log.add(change("/p/a.txt", null, state("a"), 10, 20))
    log.addUnsaved("/p/big.bin")
    log.addNote("A note.")
    log.clear()
    assert.equal(log.isEmpty, true)
    assert.deepEqual(log.report(), { changes: [] })
  })
})

describe("combineReports", () => {
  test("no reports give an empty report", () => {
    assert.deepEqual(combineReports([]), { changes: [] })
  })

  test("the changes of one file in several reports become one change", () => {
    const report = combineReports([
      { changes: [change("/p/a.txt", state("v1"), state("v2"), 10, 20)] },
      { changes: [change("/p/b.txt", null, state("b1"), 25, 26)] },
      { changes: [change("/p/a.txt", state("v2"), state("v3"), 30, 40)] },
    ])
    assert.equal(report.changes.length, 2)
    const first = report.changes.find((item) => item.path === "/p/a.txt")
    assert.equal(first?.before?.blob, "v1")
    assert.equal(first?.after?.blob, "v3")
  })

  test("unsaved files and notes of all reports are joined without repeats", () => {
    const report = combineReports([
      { changes: [], unsaved: ["/p/big.bin"], notes: ["Note one."] },
      { changes: [], unsaved: ["/p/big.bin", "/p/huge.bin"], notes: ["Note one.", "Note two."] },
      { changes: [] },
    ])
    assert.deepEqual(report.unsaved, ["/p/big.bin", "/p/huge.bin"])
    assert.deepEqual(report.notes, ["Note one.", "Note two."])
  })

  test("a file that returns to its first state over several reports is left out", () => {
    const report = combineReports([
      { changes: [change("/p/a.txt", state("v1"), state("v2"), 10, 20)] },
      { changes: [change("/p/a.txt", state("v2"), state("v1"), 30, 40)] },
    ])
    assert.deepEqual(report.changes, [])
  })
})
