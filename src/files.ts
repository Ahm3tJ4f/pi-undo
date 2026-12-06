import type { Stats } from "node:fs"
import { chmod, lstat, mkdir, readFile, readlink, realpath, rmdir, symlink, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { BlobStore } from "./blobs.ts"
import type { FileState } from "./types.ts"

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g
const EXECUTE_BITS = 0o111
const READ_BITS = 0o444
const OWNER_WRITE_BIT = 0o200

/** Why a file cannot be saved, as the end of a sentence about the file. */
export type UnsavedReason = "is not a regular file" | "is too large"

/** A file that exists but that pi-undo cannot save. */
export class UnsavedFileError extends Error {
  readonly file: string
  readonly reason: UnsavedReason

  constructor(file: string, reason: UnsavedReason) {
    super(`${file} ${reason}`)
    this.name = "UnsavedFileError"
    this.file = file
    this.reason = reason
  }
}

export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

/** Resolves the `path` argument of a pi file tool in the same way as pi. */
export function resolveToolPath(input: string, cwd: string): string {
  let file = input.replace(UNICODE_SPACES, " ")
  if (file.startsWith("@")) file = file.slice(1)
  if (file === "~") return homedir()
  if (file.startsWith("~/")) return path.join(homedir(), file.slice(2))
  if (file.startsWith("file://")) return fileURLToPath(file)
  return path.resolve(cwd, file)
}

/**
 * Returns the path with all symbolic links resolved. The file does not have
 * to exist: the part of the path that exists is resolved.
 */
export async function canonicalPath(file: string): Promise<string> {
  const absolute = path.resolve(file)
  try {
    return await realpath(absolute)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  const parent = path.dirname(absolute)
  if (parent === absolute) return absolute
  return path.join(await canonicalPath(parent), path.basename(absolute))
}

export function isInside(directory: string, file: string): boolean {
  const relative = path.relative(directory, file)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

/**
 * Reads the file and saves its content. Returns `null` when the file does
 * not exist. Throws `UnsavedFileError` for a file that cannot be saved.
 */
export async function captureFile(blobs: BlobStore, file: string, maxBytes: number): Promise<FileState> {
  let stats: Stats
  try {
    stats = await lstat(file)
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
  if (stats.isSymbolicLink()) {
    return { blob: await blobs.write(Buffer.from(await readlink(file))), mode: "120000" }
  }
  if (!stats.isFile()) throw new UnsavedFileError(file, "is not a regular file")
  if (stats.size > maxBytes) throw new UnsavedFileError(file, "is too large")
  const content = await readFile(file)
  return { blob: await blobs.write(content), mode: stats.mode & EXECUTE_BITS ? "100755" : "100644" }
}

/** Writes the content to the path and gives the file the mode of `state`. */
export async function writeFileState(file: string, state: NonNullable<FileState>, content: Buffer): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const existing = await lstat(file).catch((error: unknown) => {
    if (isMissing(error)) return undefined
    throw error
  })

  if (state.mode === "120000") {
    if (existing) await removeEntry(file, existing)
    await symlink(content.toString("utf8"), file)
    return
  }

  // A symbolic link or an empty directory can be in the place of the file.
  if (existing && !existing.isFile()) await removeEntry(file, existing)
  const previous = existing?.isFile() ? existing.mode & 0o777 : undefined
  const madeWritable = await writeContent(file, content, previous)

  const permissions = previous ?? (await lstat(file)).mode & 0o777
  const wanted = state.mode === "100755" ? permissions | ((permissions & READ_BITS) >> 2) : permissions & ~EXECUTE_BITS
  if (madeWritable || wanted !== permissions) await chmod(file, wanted)
}

/**
 * Writes the content. A file that its owner cannot write gets the write
 * permission for the time of the write. Returns true in that case: the
 * caller gives the file its permissions back.
 */
async function writeContent(file: string, content: Buffer, permissions: number | undefined): Promise<boolean> {
  try {
    await writeFile(file, content)
    return false
  } catch (error) {
    const isDenied = (error as NodeJS.ErrnoException).code === "EACCES"
    if (!isDenied || permissions === undefined) throw error
    await chmod(file, permissions | OWNER_WRITE_BIT)
    await writeFile(file, content)
    return true
  }
}

/** The path as the user writes it: with `~` for the home directory. */
export function shortPath(file: string): string {
  const home = homedir()
  if (file === home) return "~"
  return isInside(home, file) ? path.join("~", path.relative(home, file)) : file
}

/** Deletes the file. A file that does not exist is not an error. */
export async function deleteFile(file: string): Promise<void> {
  try {
    await unlink(file)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

/**
 * Removes the directories above `file` that are empty. It stops at the first
 * directory that is not empty. It only removes directories below one of the
 * `boundaries`, and never a boundary itself.
 *
 * @param keepMadeBefore A directory made before this time stays, in milliseconds since 1970. 0 keeps none.
 */
export async function removeEmptyParents(
  file: string,
  boundaries: readonly string[],
  keepMadeBefore = 0,
): Promise<void> {
  let directory = path.dirname(file)
  while (!boundaries.includes(directory) && boundaries.some((boundary) => isInside(boundary, directory))) {
    try {
      // A file system that does not record when a directory was made gives 0. Then the directory goes.
      const madeAt = (await lstat(directory)).birthtimeMs
      if (madeAt > 0 && madeAt < keepMadeBefore) return
      await rmdir(directory)
    } catch {
      return
    }
    directory = path.dirname(directory)
  }
}

async function removeEntry(file: string, stats: Stats): Promise<void> {
  if (stats.isDirectory()) await rmdir(file)
  else await unlink(file)
}
