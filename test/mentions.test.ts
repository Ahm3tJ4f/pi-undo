import assert from "node:assert/strict"
import { homedir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { MAX_MENTIONS, mentionedPaths, pathsInToolInput } from "../src/mentions.ts"

const CWD = "/work/app"
const HOME = homedir()

function mentions(command: string): string[] {
  return mentionedPaths(command, CWD)
}

test("the words of a command are mentions in the order of the command", () => {
  assert.deepEqual(mentions("one two three"), ["/work/app/one", "/work/app/two", "/work/app/three"])
})

test("a redirection target is a mention", () => {
  assert.deepEqual(mentions("echo hi > out.txt"), ["/work/app/echo", "/work/app/hi", "/work/app/out.txt"])
})

test("redirection operators and file descriptors are not mentions", () => {
  assert.deepEqual(mentions("run 2>err.log >>out.log &>all.log 2>&1 <in.txt"), [
    "/work/app/run",
    "/work/app/err.log",
    "/work/app/out.log",
    "/work/app/all.log",
    "/work/app/in.txt",
  ])
})

test("shell operators separate words", () => {
  assert.deepEqual(mentions("a;b&c|d&&e||f(g){h}\ni"), [
    "/work/app/a",
    "/work/app/b",
    "/work/app/c",
    "/work/app/d",
    "/work/app/e",
    "/work/app/f",
    "/work/app/g",
    "/work/app/h",
    "/work/app/i",
  ])
})

test("quotes and backslashes keep spaces inside a word", () => {
  assert.deepEqual(mentions(`cp 'a b.txt' "c d.txt" e\\ f.txt`), [
    "/work/app/cp",
    "/work/app/a b.txt",
    "/work/app/c d.txt",
    "/work/app/e f.txt",
  ])
})

test("the words of a command substitution are mentions", () => {
  const result = mentions("echo $(cat list.txt) > `date +%s`.txt")
  assert.ok(result.includes("/work/app/list.txt"))
  assert.ok(result.includes("/work/app/date"))
})

test("a comment is not a mention", () => {
  assert.deepEqual(mentions("cmd1; cmd2 file\\ with\\ space.txt # comment words here"), [
    "/work/app/cmd1",
    "/work/app/cmd2",
    "/work/app/file with space.txt",
  ])
})

test("a hash inside a word does not start a comment", () => {
  assert.deepEqual(mentions("touch a#b.txt"), ["/work/app/touch", "/work/app/a#b.txt"])
})

test("a comment ends at the end of its line", () => {
  assert.deepEqual(mentions("one # two\nthree"), ["/work/app/one", "/work/app/three"])
})

test("the body of a here-document is not a mention", () => {
  const body = Array.from({ length: 500 }, (_, index) => `line${index} body/path${index}.txt`).join("\n")
  const command = `cat > notes/a.txt <<'EOF'\n${body}\nEOF\nrm after.txt`
  const started = performance.now()
  const result = mentions(command)
  assert.ok(performance.now() - started < 1000)
  assert.deepEqual(result, ["/work/app/cat", "/work/app/notes/a.txt", "/work/app/rm", "/work/app/after.txt"])
})

test("a here-document delimiter can be quoted, plain, or have a dash", () => {
  for (const operator of ["<<EOF", '<<"EOF"', "<<'EOF'", "<<-EOF"]) {
    assert.deepEqual(mentions(`cat ${operator}\nbody.txt\nEOF\nlast.txt`), ["/work/app/cat", "/work/app/last.txt"])
  }
})

test("a here-document with a dash accepts tabs before the closing line", () => {
  assert.deepEqual(mentions("cat <<-EOF\n\tbody.txt\n\t\tEOF\nlast.txt"), ["/work/app/cat", "/work/app/last.txt"])
})

test("a here-document without a closing line skips the rest of the text", () => {
  assert.deepEqual(mentions("cat <<EOF\nbody.txt\n EOF\nmore.txt"), ["/work/app/cat"])
})

test("an option has no mention", () => {
  assert.deepEqual(mentions("ls -la --color"), ["/work/app/ls"])
})

test("the value of an option with an equals sign is a mention", () => {
  assert.deepEqual(mentions("tool --output=build/out.bin --verbose"), ["/work/app/tool", "/work/app/build/out.bin"])
  assert.deepEqual(mentions("tool -o=out.bin"), ["/work/app/tool", "/work/app/out.bin"])
})

test("the value of a variable assignment is a mention", () => {
  assert.deepEqual(mentions("OUT=logs/run.log make"), ["/work/app/logs/run.log", "/work/app/make"])
})

test("an empty word and a URL are not mentions", () => {
  assert.deepEqual(mentions("curl -o page.html https://example.com/x ''"), ["/work/app/curl", "/work/app/page.html"])
})

test("a tilde at the start of a word is the home directory", () => {
  assert.deepEqual(mentions("cat ~ ~/notes.txt"), ["/work/app/cat", HOME, path.join(HOME, "notes.txt")])
})

test("a tilde that is quoted or not at the start stays as it is", () => {
  assert.deepEqual(mentions(`cat '~/a.txt' x~/b.txt ~other/c.txt`), [
    "/work/app/cat",
    "/work/app/~/a.txt",
    "/work/app/x~/b.txt",
    "/work/app/~other/c.txt",
  ])
})

test("HOME is replaced outside single quotes", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: this is shell syntax
  assert.deepEqual(mentions('cat $HOME/a.txt ${HOME}/b.txt "$HOME/a b.txt"'), [
    "/work/app/cat",
    path.join(HOME, "a.txt"),
    path.join(HOME, "b.txt"),
    path.join(HOME, "a b.txt"),
  ])
})

test("a variable that cannot be resolved is not a mention", () => {
  assert.deepEqual(mentions("cat '$HOME/c.txt' $OTHER/d.txt $HOMEDIR/e.txt \\$HOME/f.txt"), ["/work/app/cat"])
})

test("PWD is the current base directory", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: this is shell syntax
  assert.deepEqual(mentions("cat $PWD/a.txt && cd sub && cat ${PWD}/b.txt"), [
    "/work/app/cat",
    "/work/app/a.txt",
    "/work/app/cd",
    "/work/app/sub",
    "/work/app/sub/cat",
    "/work/app/sub/b.txt",
  ])
})

test("a glob character gives the directory before it", () => {
  assert.deepEqual(mentions("rm src/gen/*.ts a/b?/c d/[xy]"), [
    "/work/app/rm",
    "/work/app/src/gen",
    "/work/app/a",
    "/work/app/d",
  ])
})

test("a glob without a directory is not a mention", () => {
  assert.deepEqual(mentions("rm *.log /*.log"), ["/work/app/rm"])
})

test("a quoted glob character is part of the name", () => {
  assert.deepEqual(mentions(`rm 'a*.log' "b?.log" c\\*.log`), [
    "/work/app/rm",
    "/work/app/a*.log",
    "/work/app/b?.log",
    "/work/app/c*.log",
  ])
})

test("cd changes the base directory of the next words", () => {
  const result = mentions("cd packages/core && rm -rf dist && touch ./new.txt")
  assert.ok(result.includes("/work/app/packages/core"))
  assert.ok(result.includes("/work/app/packages/core/dist"))
  assert.ok(result.includes("/work/app/packages/core/new.txt"))
})

test("pushd changes the base directory and a second cd is relative to it", () => {
  assert.deepEqual(mentions("pushd a; cd b; touch c.txt").slice(-3), [
    "/work/app/a/b",
    "/work/app/a/b/touch",
    "/work/app/a/b/c.txt",
  ])
})

test("cd with an absolute directory changes the base directory", () => {
  assert.ok(mentions("cd /tmp/x && touch y.txt").includes("/tmp/x/y.txt"))
})

test("cd without a directory or with a dash keeps the base directory", () => {
  assert.ok(mentions("cd; touch a.txt").includes("/work/app/a.txt"))
  assert.ok(mentions("cd - && touch a.txt").includes("/work/app/a.txt"))
})

test("cd to a directory that cannot be resolved keeps the base directory", () => {
  assert.ok(mentions("cd $OTHER && touch a.txt").includes("/work/app/a.txt"))
})

test("the base directory stays for the rest of the command", () => {
  assert.ok(mentions("(cd sub); touch a.txt").includes("/work/app/sub/a.txt"))
})

test("an absolute path stays absolute", () => {
  assert.deepEqual(mentions("cp /etc/hosts /tmp/hosts.bak"), ["/work/app/cp", "/etc/hosts", "/tmp/hosts.bak"])
})

test("a path is returned one time", () => {
  assert.deepEqual(mentions("cat a.txt ./a.txt /work/app/a.txt a.txt"), ["/work/app/cat", "/work/app/a.txt"])
})

test("a command gives at most MAX_MENTIONS paths", () => {
  const command = Array.from({ length: 200 }, (_, index) => `file${index}.txt`).join(" ")
  const result = mentions(command)
  assert.equal(result.length, MAX_MENTIONS)
  assert.equal(result[0], "/work/app/file0.txt")
})

test("an unbalanced quote makes the rest of the text one word", () => {
  assert.deepEqual(mentions("echo 'unbalanced"), ["/work/app/echo", "/work/app/unbalanced"])
  assert.deepEqual(mentions('echo "a b > c'), ["/work/app/echo", "/work/app/a b > c"])
})

test("odd text does not throw", () => {
  for (const command of ["", "\\", "${", "$(", "`", "<<", "cat <<EOF", "cd", ">", "'", '"\\', "a\\\nb", "${HOME"]) {
    assert.doesNotThrow(() => mentions(command))
  }
})

test("a very long word with many variables is read in a short time", () => {
  const command = `echo "${"$a bcdefgh".repeat(100_000)}" > out.txt`
  const start = performance.now()

  const paths = mentionedPaths(command, "/project")

  assert.ok(performance.now() - start < 5_000, "reading the command takes less than five seconds")
  assert.ok(paths.includes("/project/out.txt"))
})

test("a command is read only up to one megabyte", () => {
  const command = `${"echo word; ".repeat(100_000)}cat late.txt`

  assert.equal(mentionedPaths(command, "/project").includes("/project/late.txt"), false)
})

test("the strings in the input of a tool are paths relative to the cwd", () => {
  const input = { path: "src/a.ts", options: { backup: "/tmp/a.bak", home: "~/notes.txt" } }

  assert.deepEqual(pathsInToolInput(input, CWD), ["/work/app/src/a.ts", "/tmp/a.bak", path.join(HOME, "notes.txt")])
})

test("a path deep in the objects and lists of a tool input is found", () => {
  const input = { options: { targets: [{ file: "secret/key.txt" }] } }

  assert.deepEqual(pathsInToolInput(input, CWD), ["/work/app/secret/key.txt"])
})

test("texts with more than one line, addresses on the web and empty texts in a tool input are not paths", () => {
  const input = { content: "line one\nline two", url: "https://example.com/a", empty: "", count: 3 }

  assert.deepEqual(pathsInToolInput(input, CWD), [])
})
