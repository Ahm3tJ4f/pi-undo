import { homedir } from "node:os"
import path from "node:path"

/** The largest number of paths that one command gives. */
export const MAX_MENTIONS = 64

const BLANKS = " \t\r"
const WORD_END = " \t\r\n;&|(){}<>`"
const COMMAND_SEPARATORS = ";&|(){}`"
const GLOB_CHARACTERS = "*?["
const DIRECTORY_COMMANDS = new Set(["cd", "pushd"])
const ESCAPABLE_IN_DOUBLE_QUOTES = '$`"\\'

// The longest operator comes first, so that `&>>` is not read as `&>`.
const REDIRECTION = /&>>|&>|<<<|<<-?|[<>]&(?:\d+-?|-)?|<>|>>|>\||<|>/y
const OPTION_VALUE = /^--?[^=]+=/
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const VARIABLE = /^\$(?:\{(HOME|PWD)\}|(HOME|PWD)(?![A-Za-z0-9_]))/
/** The longest text that `VARIABLE` reads: `${HOME}`. */
const VARIABLE_MAX_LENGTH = 7
/** A longer command is read only up to this length. Reading must not hold up the command. */
const MAX_COMMAND_LENGTH = 1024 * 1024
const FILE_DESCRIPTOR = /^\d+$/

type Quote = "none" | "single" | "double" | "escaped"

/** One character of a word, with the way the shell quoted it. */
interface WordCharacter {
  value: string
  quote: Quote
}

interface CommandWord {
  characters: WordCharacter[]
  /** The word is the first word of a command. */
  startsCommand: boolean
}

interface HeredocDelimiter {
  text: string
  /** The form `<<-` allows tabs before the closing line. */
  stripsTabs: boolean
}

interface Candidate {
  path: string
  /** The word has a glob character, and `path` is the directory before it. */
  isPattern: boolean
}

/**
 * Returns the paths that a shell command names, as absolute paths, in the
 * order of the command and without duplicates. This is a best guess from the
 * text of the command. A returned path does not have to exist.
 */
export function mentionedPaths(command: string, cwd: string): string[] {
  const mentions = new Set<string>()
  let base = cwd
  let awaitsDirectory = false
  for (const word of new CommandScanner(command.slice(0, MAX_COMMAND_LENGTH)).words()) {
    if (word.startsCommand) awaitsDirectory = false
    const text = wordText(word.characters)
    const characters = candidateCharacters(word.characters)
    const candidate = characters && resolveCandidate(characters, base)
    if (candidate) mentions.add(candidate.path)
    if (awaitsDirectory && !text.startsWith("-")) {
      if (candidate && !candidate.isPattern) base = candidate.path
      awaitsDirectory = false
    }
    if (word.startsCommand && DIRECTORY_COMMANDS.has(text)) awaitsDirectory = true
    if (mentions.size >= MAX_MENTIONS) break
  }
  return [...mentions]
}

/** Tool inputs are read to this depth of nested objects and lists. */
const MAX_INPUT_DEPTH = 6
const MAX_PATH_LENGTH = 1024

/**
 * Returns the strings in the input of a tool that can be paths, as absolute
 * paths. Tools of other extensions name the files that they write in their
 * input, for example in a `path` argument. This is a best guess too.
 */
export function pathsInToolInput(input: unknown, cwd: string): string[] {
  const paths = new Set<string>()
  const visit = (value: unknown, depth: number): void => {
    if (paths.size >= MAX_MENTIONS || depth > MAX_INPUT_DEPTH) return
    if (typeof value === "string") {
      const isOneLine = value !== "" && value.length <= MAX_PATH_LENGTH && !/[\n\0]/.test(value)
      if (isOneLine && !value.includes("://")) paths.add(path.resolve(cwd, expandHome(value)))
    } else if (typeof value === "object" && value !== null) {
      for (const item of Object.values(value)) visit(item, depth + 1)
    }
  }
  visit(input, 0)
  return [...paths]
}

function expandHome(text: string): string {
  if (text === "~") return homedir()
  return text.startsWith("~/") ? path.join(homedir(), text.slice(2)) : text
}

/** Splits the text of a shell command into words. */
class CommandScanner {
  private readonly text: string
  private position = 0
  private startsCommand = true
  private readonly pendingHeredocs: HeredocDelimiter[] = []

  constructor(text: string) {
    this.text = text
  }

  *words(): Generator<CommandWord> {
    while (this.position < this.text.length) {
      const character = this.text.charAt(this.position)
      if (character === "\n") {
        this.position++
        this.skipHeredocBodies()
        this.startsCommand = true
      } else if (BLANKS.includes(character)) {
        this.position++
      } else if (this.text.startsWith("\\\n", this.position)) {
        this.position += 2
      } else if (character === "#") {
        this.skipComment()
      } else if (this.readRedirection()) {
        // The word after the operator is a normal word.
      } else if (COMMAND_SEPARATORS.includes(character)) {
        this.position++
        this.startsCommand = true
      } else if (this.text.startsWith("$(", this.position)) {
        this.position += 2
        this.startsCommand = true
      } else {
        const characters = this.readWord()
        if (this.isFileDescriptor(characters)) continue
        yield { characters, startsCommand: this.startsCommand }
        this.startsCommand = false
      }
    }
  }

  private skipComment(): void {
    const lineEnd = this.text.indexOf("\n", this.position)
    this.position = lineEnd === -1 ? this.text.length : lineEnd
  }

  /** Reads a redirection operator. Returns `false` when there is none. */
  private readRedirection(): boolean {
    REDIRECTION.lastIndex = this.position
    const operator = REDIRECTION.exec(this.text)?.[0]
    if (operator === undefined) return false
    this.position += operator.length
    if (operator === "<<" || operator === "<<-") this.readHeredocDelimiter(operator === "<<-")
    return true
  }

  private readHeredocDelimiter(stripsTabs: boolean): void {
    while (this.position < this.text.length && BLANKS.includes(this.text.charAt(this.position))) this.position++
    const text = wordText(this.readWord())
    if (text !== "") this.pendingHeredocs.push({ text, stripsTabs })
  }

  /** Skips the lines of the here-documents that started on the line before. */
  private skipHeredocBodies(): void {
    for (const delimiter of this.pendingHeredocs.splice(0)) {
      while (this.position < this.text.length) {
        const lineEnd = this.text.indexOf("\n", this.position)
        const line = this.text.slice(this.position, lineEnd === -1 ? this.text.length : lineEnd)
        this.position = lineEnd === -1 ? this.text.length : lineEnd + 1
        if ((delimiter.stripsTabs ? line.replace(/^\t+/, "") : line) === delimiter.text) break
      }
    }
  }

  /** The number before a redirection is a file descriptor, not a word. */
  private isFileDescriptor(characters: readonly WordCharacter[]): boolean {
    const next = this.text.charAt(this.position)
    const isUnquoted = characters.every((character) => character.quote === "none")
    return (next === "<" || next === ">") && isUnquoted && FILE_DESCRIPTOR.test(wordText(characters))
  }

  private readWord(): WordCharacter[] {
    const characters: WordCharacter[] = []
    while (this.position < this.text.length) {
      const character = this.text.charAt(this.position)
      if (character === "'") this.readSingleQuoted(characters)
      else if (character === '"') this.readDoubleQuoted(characters)
      else if (character === "\\") this.readEscape(characters)
      else if (this.text.startsWith("${", this.position)) this.readBraces(characters)
      else if (WORD_END.includes(character) || this.text.startsWith("$(", this.position)) break
      else this.take(characters, "none")
    }
    return characters
  }

  private take(characters: WordCharacter[], quote: Quote): void {
    characters.push({ value: this.text.charAt(this.position), quote })
    this.position++
  }

  private readSingleQuoted(characters: WordCharacter[]): void {
    this.position++
    while (this.position < this.text.length && this.text.charAt(this.position) !== "'") this.take(characters, "single")
    this.position++
  }

  private readDoubleQuoted(characters: WordCharacter[]): void {
    this.position++
    while (this.position < this.text.length && this.text.charAt(this.position) !== '"') {
      if (this.text.charAt(this.position) !== "\\") this.take(characters, "double")
      else this.readDoubleQuotedEscape(characters)
    }
    this.position++
  }

  private readDoubleQuotedEscape(characters: WordCharacter[]): void {
    const next = this.text.charAt(this.position + 1)
    if (next === "\n") {
      this.position += 2
    } else if (next !== "" && ESCAPABLE_IN_DOUBLE_QUOTES.includes(next)) {
      this.position++
      this.take(characters, "escaped")
    } else {
      this.take(characters, "double")
    }
  }

  private readEscape(characters: WordCharacter[]): void {
    this.position++
    if (this.text.charAt(this.position) === "\n") this.position++
    else if (this.position < this.text.length) this.take(characters, "escaped")
  }

  /** Reads `${NAME}` as part of the word. The braces do not separate words here. */
  private readBraces(characters: WordCharacter[]): void {
    while (this.position < this.text.length) {
      const character = this.text.charAt(this.position)
      if (BLANKS.includes(character) || character === "\n") return
      this.take(characters, "none")
      if (character === "}") return
    }
  }
}

function wordText(characters: readonly WordCharacter[]): string {
  return characters.map((character) => character.value).join("")
}

/**
 * Returns the part of a word that can be a path. An option gives its value
 * after `=`, and a variable assignment gives its value.
 */
function candidateCharacters(characters: readonly WordCharacter[]): readonly WordCharacter[] | undefined {
  const text = wordText(characters)
  if (text.startsWith("-")) {
    const option = OPTION_VALUE.exec(text)
    return option ? characters.slice(option[0].length) : undefined
  }
  const assignment = ASSIGNMENT.exec(text)
  return assignment ? characters.slice(assignment[0].length) : characters
}

function resolveCandidate(characters: readonly WordCharacter[], base: string): Candidate | undefined {
  const { text, globIndex } = expandWord(characters, base)
  if (text === "" || text.includes("://") || text.includes("$") || text.includes("`")) return undefined
  if (globIndex === undefined) return { path: path.resolve(base, text), isPattern: false }
  const directoryEnd = text.lastIndexOf("/", globIndex)
  if (directoryEnd <= 0) return undefined
  return { path: path.resolve(base, text.slice(0, directoryEnd)), isPattern: true }
}

/**
 * Replaces the home directory and the variables that the shell would replace.
 * Also returns the place of the first glob character that is not quoted.
 */
function expandWord(
  characters: readonly WordCharacter[],
  base: string,
): { text: string; globIndex: number | undefined } {
  let text = ""
  let globIndex: number | undefined
  let index = 0
  if (startsWithHomeTilde(characters)) {
    text = homedir()
    index = 1
  }
  while (index < characters.length) {
    const character = characters[index]!
    const next = expandsVariables(character) ? wordText(characters.slice(index, index + VARIABLE_MAX_LENGTH)) : ""
    const variable = next ? VARIABLE.exec(next) : null
    if (variable) {
      text += (variable[1] ?? variable[2]) === "HOME" ? homedir() : base
      index += variable[0].length
      continue
    }
    if (globIndex === undefined && character.quote === "none" && GLOB_CHARACTERS.includes(character.value)) {
      globIndex = text.length
    }
    text += character.value
    index++
  }
  return { text, globIndex }
}

function expandsVariables(character: WordCharacter): boolean {
  return character.value === "$" && (character.quote === "none" || character.quote === "double")
}

function startsWithHomeTilde(characters: readonly WordCharacter[]): boolean {
  const [first, second] = characters
  return first?.value === "~" && first.quote === "none" && (second === undefined || second.value === "/")
}
