import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { DEFAULT_CONFIG, dataDir, loadConfig } from "../src/config.ts"

let root: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-undo-test-")))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** Writes a config file with this content and loads it. */
function load(content: string | object): ReturnType<typeof loadConfig> {
  const file = path.join(root, "pi-undo.json")
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content))
  return loadConfig(file)
}

describe("loadConfig", () => {
  test("a missing file gives the defaults", () => {
    assert.deepEqual(loadConfig(path.join(root, "missing.json")), DEFAULT_CONFIG)
  })

  test("invalid JSON gives the defaults", () => {
    assert.deepEqual(load("{ not json"), DEFAULT_CONFIG)
    assert.deepEqual(load(""), DEFAULT_CONFIG)
  })

  test("a JSON array or number gives the defaults", () => {
    assert.deepEqual(load("[1, 2]"), DEFAULT_CONFIG)
    assert.deepEqual(load("42"), DEFAULT_CONFIG)
  })

  test("the JSON value null gives the defaults", () => {
    assert.deepEqual(load("null"), DEFAULT_CONFIG)
  })

  test("an empty object gives the defaults", () => {
    assert.deepEqual(load({}), DEFAULT_CONFIG)
  })

  test("valid values are used", () => {
    assert.deepEqual(load({ exclude: ["build/", "*.log"], retentionDays: 7 }), {
      exclude: ["build/", "*.log"],
      retentionDays: 7,
    })
  })

  test("exclude keeps only strings that are not empty", () => {
    const config = load({ exclude: ["build/", "", "   ", 5, null, { a: 1 }, ["x"], "*.log"] })
    assert.deepEqual(config.exclude, ["build/", "*.log"])
  })

  test("an exclude value that is not a list gives no patterns", () => {
    assert.deepEqual(load({ exclude: "build/" }).exclude, [])
    assert.deepEqual(load({ exclude: { a: 1 } }).exclude, [])
  })

  test("retentionDays can be a fraction", () => {
    assert.equal(load({ retentionDays: 0.5 }).retentionDays, 0.5)
  })

  test("retentionDays that is zero, negative, not finite or not a number gives the default", () => {
    for (const value of [0, -3, "7", null, true, [7], {}]) {
      assert.equal(load({ retentionDays: value }).retentionDays, DEFAULT_CONFIG.retentionDays, JSON.stringify(value))
    }
    assert.equal(load('{"retentionDays": 1e999}').retentionDays, DEFAULT_CONFIG.retentionDays)
  })

  test("a bad retentionDays does not change a good exclude", () => {
    assert.deepEqual(load({ exclude: ["a/"], retentionDays: -1 }), {
      exclude: ["a/"],
      retentionDays: DEFAULT_CONFIG.retentionDays,
    })
  })

  test("unknown keys are ignored", () => {
    assert.deepEqual(load({ exclude: ["a/"], retentionDays: 3, color: "red", nested: { a: 1 } }), {
      exclude: ["a/"],
      retentionDays: 3,
    })
  })
})

describe("dataDir", () => {
  const saved = process.env.PI_UNDO_DIR

  afterEach(() => {
    if (saved === undefined) delete process.env.PI_UNDO_DIR
    else process.env.PI_UNDO_DIR = saved
  })

  test("PI_UNDO_DIR names the data directory", () => {
    process.env.PI_UNDO_DIR = path.join(root, "custom")
    assert.equal(dataDir(), path.join(root, "custom"))
  })

  test("without PI_UNDO_DIR the data directory is named pi-undo in the pi agent directory", () => {
    delete process.env.PI_UNDO_DIR
    assert.equal(path.basename(dataDir()), "pi-undo")
    assert.ok(path.isAbsolute(dataDir()))
  })
})
