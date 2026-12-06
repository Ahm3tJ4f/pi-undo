import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, rename, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { deflate, inflate } from "node:zlib"
import { isMissing } from "./files.ts"

const compress = promisify(deflate)
const decompress = promisify(inflate)

/** Fast compression. Saved files are read back rarely, and most of them are small. */
const COMPRESSION_LEVEL = 1

/**
 * File contents, saved as loose git blobs in an `objects` directory.
 *
 * The format is git's own, so git can read these blobs and this class can
 * read the blobs that git writes. No git process is necessary to save or read
 * a file.
 */
export class BlobStore {
  private readonly objectsDir: string

  constructor(objectsDir: string) {
    this.objectsDir = objectsDir
  }

  /** Saves the content and returns its blob id. A blob that exists already gets a new timestamp. */
  async write(content: Buffer): Promise<string> {
    const header = Buffer.from(`blob ${content.length}\0`)
    const id = createHash("sha1").update(header).update(content).digest("hex")
    if (await this.touch(id)) return id

    const file = this.fileOf(id)
    const temporary = path.join(path.dirname(file), `tmp_obj_${randomBytes(6).toString("hex")}`)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(temporary, await compress(Buffer.concat([header, content]), { level: COMPRESSION_LEVEL }))
    await rename(temporary, file)
    return id
  }

  /** Returns the content of a blob, or `undefined` when this store does not have it as a loose object. */
  async read(id: string): Promise<Buffer | undefined> {
    let compressed: Buffer
    try {
      compressed = await readFile(this.fileOf(id))
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
    const object = await decompress(compressed)
    return object.subarray(object.indexOf(0) + 1)
  }

  /**
   * Marks a blob as used now, so that cleanup keeps it for the full retention
   * period. Returns `false` when the blob is not in this store.
   */
  async touch(id: string): Promise<boolean> {
    const now = new Date()
    try {
      await utimes(this.fileOf(id), now, now)
      return true
    } catch (error) {
      if (isMissing(error)) return false
      throw error
    }
  }

  private fileOf(id: string): string {
    return path.join(this.objectsDir, id.slice(0, 2), id.slice(2))
  }
}
