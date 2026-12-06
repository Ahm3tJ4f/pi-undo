import assert from "node:assert/strict"
import { describe, test } from "node:test"
import type { SessionEntry } from "@earendil-works/pi-coding-agent"
import { findRedoTarget, findUndoTarget, lastInboxOffset } from "../src/session.ts"
import {
  ANCHOR_ENTRY,
  CHANGES_ENTRY,
  type ChangesData,
  type FileChange,
  type FileState,
  LEGACY_CHECKPOINT_ENTRY,
  type TimedChange,
  UNDONE_ENTRY,
  type UndoneData,
} from "../src/types.ts"

let nextId = 0

function entryId(): string {
  nextId += 1
  return `e${nextId}`
}

/** Builds a branch from plain entry objects, as pi would hand them over. */
function branch(...entries: object[]): SessionEntry[] {
  return entries as unknown as SessionEntry[]
}

function userMessage(content: string | object[], id = entryId()): object {
  return { type: "message", id, parentId: null, message: { role: "user", content } }
}

function assistantMessage(text: string): object {
  return {
    type: "message",
    id: entryId(),
    parentId: null,
    message: { role: "assistant", content: [{ type: "text", text }] },
  }
}

function custom(customType: string, data?: unknown): object {
  return { type: "custom", id: entryId(), parentId: null, customType, data }
}

function state(blob: string): FileState {
  return { blob, mode: "100644" }
}

function timed(file: string, before: FileState, after: FileState, capturedAt: number, observedAt: number): TimedChange {
  return { path: file, before, after, capturedAt, observedAt }
}

function changesEntry(changes: TimedChange[], extra: Partial<ChangesData> = {}): object {
  return custom(CHANGES_ENTRY, { v: 1, changes, ...extra })
}

function undoneData(extra: Partial<UndoneData> = {}): UndoneData {
  const changes: FileChange[] = [{ path: "/p/a.txt", before: null, after: state("a") }]
  return { v: 1, userEntryId: "user-1", leafId: "leaf-1", changes, ...extra }
}

describe("findUndoTarget", () => {
  test("a branch without a user message has no target", () => {
    assert.equal(findUndoTarget(branch()), undefined)
    assert.equal(findUndoTarget(branch(assistantMessage("hi"), custom("other"))), undefined)
  })

  test("the last user message is the target", () => {
    const target = findUndoTarget(
      branch(
        userMessage("first", "u1"),
        assistantMessage("done"),
        userMessage("second", "u2"),
        assistantMessage("done again"),
      ),
    )
    assert.equal(target?.userEntryId, "u2")
    assert.equal(target?.prompt, "second")
  })

  test("a message without later changes gives an empty report", () => {
    const target = findUndoTarget(branch(userMessage("hello", "u1"), assistantMessage("hi")))
    assert.deepEqual(target?.report, { changes: [] })
    assert.equal(target?.isLegacy, false)
    assert.equal(target?.imageCount, 0)
  })

  test("only changes after the last user message are collected", () => {
    const target = findUndoTarget(
      branch(
        userMessage("first", "u1"),
        changesEntry([timed("/p/old.txt", null, state("o"), 1, 2)]),
        userMessage("second", "u2"),
        changesEntry([timed("/p/new.txt", null, state("n"), 10, 20)]),
      ),
    )
    assert.deepEqual(
      target?.report.changes.map((change) => change.path),
      ["/p/new.txt"],
    )
  })

  test("changes of several entries are combined for each file", () => {
    const target = findUndoTarget(
      branch(
        userMessage("go", "u1"),
        changesEntry([timed("/p/a.txt", state("v1"), state("v2"), 10, 20)], { inboxOffset: 5 }),
        assistantMessage("working"),
        changesEntry([
          timed("/p/a.txt", state("v2"), state("v3"), 30, 40),
          timed("/p/b.txt", null, state("b"), 31, 32),
        ]),
      ),
    )
    const changes = target?.report.changes ?? []
    assert.equal(changes.length, 2)
    const first = changes.find((change) => change.path === "/p/a.txt")
    assert.equal(first?.before?.blob, "v1")
    assert.equal(first?.after?.blob, "v3")
  })

  test("a file that returned to its first state is not in the report", () => {
    const target = findUndoTarget(
      branch(
        userMessage("go", "u1"),
        changesEntry([timed("/p/a.txt", state("v1"), state("v2"), 10, 20)]),
        changesEntry([timed("/p/a.txt", state("v2"), state("v1"), 30, 40)]),
      ),
    )
    assert.deepEqual(target?.report.changes, [])
  })

  test("unsaved files and notes of the entries are in the report", () => {
    const target = findUndoTarget(
      branch(
        userMessage("go", "u1"),
        changesEntry([], { unsaved: ["/p/big.bin"], notes: ["A note."] }),
        changesEntry([], { unsaved: ["/p/big.bin"], notes: ["A note.", "Another."] }),
      ),
    )
    assert.deepEqual(target?.report.unsaved, ["/p/big.bin"])
    assert.deepEqual(target?.report.notes, ["A note.", "Another."])
  })

  test("a prompt that is a list of parts joins the text parts and counts the images", () => {
    const target = findUndoTarget(
      branch(
        userMessage(
          [
            { type: "text", text: "look at this" },
            { type: "image", data: "AAAA", mimeType: "image/png" },
            { type: "text", text: "and this" },
            { type: "image", data: "BBBB", mimeType: "image/png" },
          ],
          "u1",
        ),
      ),
    )
    assert.equal(target?.prompt, "look at this\nand this")
    assert.equal(target?.imageCount, 2)
  })

  test("a prompt with only an image has an empty text", () => {
    const target = findUndoTarget(branch(userMessage([{ type: "image", data: "AAAA", mimeType: "image/png" }], "u1")))
    assert.equal(target?.prompt, "")
    assert.equal(target?.imageCount, 1)
  })

  test("a checkpoint entry of an old version after the message makes the target legacy", () => {
    const target = findUndoTarget(branch(userMessage("old", "u1"), custom(LEGACY_CHECKPOINT_ENTRY, { tree: "abc" })))
    assert.equal(target?.isLegacy, true)
  })

  test("a checkpoint entry before the message does not make the target legacy", () => {
    const target = findUndoTarget(branch(custom(LEGACY_CHECKPOINT_ENTRY, { tree: "abc" }), userMessage("new", "u1")))
    assert.equal(target?.isLegacy, false)
  })

  test("changes entries with a wrong version or without a changes list are ignored", () => {
    const target = findUndoTarget(
      branch(
        userMessage("go", "u1"),
        custom(CHANGES_ENTRY, { v: 2, changes: [timed("/p/v2.txt", null, state("a"), 1, 2)] }),
        custom(CHANGES_ENTRY, { v: 1 }),
        custom(CHANGES_ENTRY, { v: 1, changes: "no list" }),
        custom(CHANGES_ENTRY, undefined),
        custom(CHANGES_ENTRY, null),
        changesEntry([timed("/p/good.txt", null, state("g"), 1, 2)]),
      ),
    )
    assert.deepEqual(
      target?.report.changes.map((change) => change.path),
      ["/p/good.txt"],
    )
  })

  test("custom entries of other types are ignored", () => {
    const target = findUndoTarget(
      branch(
        userMessage("go", "u1"),
        custom("other/type", { v: 1, changes: [timed("/p/x.txt", null, state("x"), 1, 2)] }),
      ),
    )
    assert.deepEqual(target?.report.changes, [])
  })
})

describe("findRedoTarget", () => {
  test("an undone entry at the end of the branch gives its data", () => {
    const data = undoneData()
    assert.deepEqual(findRedoTarget(branch(userMessage("go"), custom(UNDONE_ENTRY, data))), data)
  })

  test("an undone entry that only custom entries follow is still found", () => {
    const data = undoneData()
    assert.deepEqual(findRedoTarget(branch(custom(UNDONE_ENTRY, data), custom(ANCHOR_ENTRY), custom("other"))), data)
  })

  test("model, thinking level and label entries after the undo do not cancel it", () => {
    const data = undoneData()
    const result = findRedoTarget(
      branch(
        custom(UNDONE_ENTRY, data),
        { type: "model_change", id: entryId(), parentId: null, provider: "p", modelId: "m" },
        { type: "thinking_level_change", id: entryId(), parentId: null, thinkingLevel: "high" },
        { type: "label", id: entryId(), parentId: null, targetId: "x", label: "mark" },
      ),
    )
    assert.deepEqual(result, data)
  })

  test("a message after the undo cancels it", () => {
    assert.equal(findRedoTarget(branch(custom(UNDONE_ENTRY, undoneData()), userMessage("new"))), undefined)
    assert.equal(findRedoTarget(branch(custom(UNDONE_ENTRY, undoneData()), assistantMessage("hi"))), undefined)
  })

  test("a custom message, a compaction or a branch summary after the undo cancels it", () => {
    for (const type of ["custom_message", "compaction", "branch_summary"]) {
      const later = { type, id: entryId(), parentId: null }
      assert.equal(findRedoTarget(branch(custom(UNDONE_ENTRY, undoneData()), later)), undefined, type)
    }
  })

  test("a branch without an undo has no target", () => {
    assert.equal(findRedoTarget(branch()), undefined)
    assert.equal(findRedoTarget(branch(userMessage("go"), assistantMessage("hi"), custom("other"))), undefined)
  })

  test("malformed undone data is not a target", () => {
    for (const data of [
      undefined,
      null,
      { v: 2, leafId: "l", changes: [] },
      { v: 1, changes: [] },
      { v: 1, leafId: "l" },
      { v: 1, leafId: 5, changes: [] },
    ]) {
      assert.equal(findRedoTarget(branch(custom(UNDONE_ENTRY, data))), undefined, JSON.stringify(data))
    }
  })

  test("the last undo is the target when there are two", () => {
    const first = undoneData({ leafId: "leaf-first" })
    const second = undoneData({ leafId: "leaf-second" })
    assert.equal(
      findRedoTarget(branch(custom(UNDONE_ENTRY, first), custom(UNDONE_ENTRY, second)))?.leafId,
      "leaf-second",
    )
  })
})

describe("lastInboxOffset", () => {
  const session = "session-1"
  const read = (inboxOffset: number, inboxSession = session) => changesEntry([], { inboxOffset, inboxSession })

  test("it is undefined without entries or without any offset", () => {
    assert.equal(lastInboxOffset(branch(), session), undefined)
    assert.equal(lastInboxOffset(branch(userMessage("go"), changesEntry([])), session), undefined)
  })

  test("it is the largest offset of all changes entries", () => {
    const entries = branch(read(120), userMessage("go"), read(300), read(200), changesEntry([]))
    assert.equal(lastInboxOffset(entries, session), 300)
  })

  test("it looks at entries before the last user message too", () => {
    assert.equal(lastInboxOffset(branch(read(77), userMessage("go")), session), 77)
  })

  test("an offset of another session does not count: a fork has the entries of its parent but another inbox", () => {
    const entries = branch(read(500, "parent-session"), read(40), changesEntry([], { inboxOffset: 900 }))
    assert.equal(lastInboxOffset(entries, session), 40)
  })

  test("malformed changes entries and other custom entries are ignored", () => {
    const entries = branch(
      custom(CHANGES_ENTRY, { v: 2, changes: [], inboxOffset: 999, inboxSession: session }),
      custom(CHANGES_ENTRY, { v: 1, inboxOffset: 999, inboxSession: session }),
      custom("other", { v: 1, changes: [], inboxOffset: 999, inboxSession: session }),
      read(5),
    )
    assert.equal(lastInboxOffset(entries, session), 5)
  })
})
