# pi-undo user stories

This file lists what pi-undo does, one behavior for each story. Each story names the test that covers it.

## Undo

- US-1: When you type `/undo`, pi-undo removes your last message from the conversation and reverts the files that the agent changed after it.
  `test/undo.test.ts: "undo reverts a file that the write tool changed and removes the message"`
- US-2: When the editor is empty, `/undo` puts the text of your message in the editor.
  `test/undo.test.ts: "undo reverts a file that the write tool changed and removes the message"`
- US-3: When the editor has text, `/undo` keeps that text.
  `test/stories.test.ts: "undo keeps a text that is already in the editor"`
- US-4: When you type `/undo` two times, pi-undo goes back two messages.
  `test/undo.test.ts: "two undos revert the last two messages, and two redos bring them back in order"`
- US-5: When the agent works and you type `/undo`, pi-undo stops the agent first. Then it undoes the message.
  `test/stories.test.ts: "undo while the agent still runs stops the agent first and then undoes"`
- US-6: When a message has no file changes, `/undo` removes only the message. It does not ask.
  `test/stories.test.ts: "undo of a message that changed no files removes the message and does not ask"`
- US-7: When the session has no message, `/undo` says "Nothing to undo".
  `test/undo.test.ts: "undo with nothing in the session says so"`
- US-8: When you can undo the first message of a session, the next message starts from the position before it.
  `test/stories.test.ts: "undo of the first message works, and the next message starts from the position before it"`
- US-9: When you send a message while the agent works, that message is its own undo step.
  `test/stories.test.ts: "a steering message is its own undo unit"`
- US-10: When `/undo` shows the files, each file has one line with A, D or M and the line counts. The last line is the total.
  `test/summary.test.ts: "the total adds up all files"`
- US-11: When you say no in the `/undo` dialog, pi-undo changes nothing.
  `test/undo.test.ts: "undo keeps the files when the user says no"`
- US-12: When pi shows no dialog (no user interface), `/undo` does not ask and still undoes.
  `test/stories.test.ts: "undo without a user interface does not ask and still undoes"`
- US-13: When the conversation cannot move, pi-undo puts the files back and changes nothing.
  `test/undo.test.ts: "undo puts the files back when the conversation cannot move"`
- US-14: When you type `/diff`, pi-undo shows what `/undo` would revert and changes nothing.
  `test/stories.test.ts: "/diff shows the files and the total and changes nothing"`
- US-46: When `/undo` stopped the agent and you say no in the dialog, pi-undo changes nothing. It says that the agent is stopped.
  `test/stories.test.ts: "no to the question of an undo that stopped the agent keeps the files and says that the agent is stopped"`

## Redo

- US-15: When you type `/redo` after `/undo`, pi-undo brings back the files and the message.
  `test/undo.test.ts: "redo brings the files and the message back"`
- US-16: When you type `/redo` two times after two undos, the messages come back in the old order.
  `test/undo.test.ts: "two undos revert the last two messages, and two redos bring them back in order"`
- US-17: When you send a new message after `/undo`, there is nothing to redo.
  `test/undo.test.ts: "a new message after an undo leaves nothing to redo"`
- US-18: When you did not use `/undo`, `/redo` says "Nothing to redo".
  `test/stories.test.ts: "redo without an undo says that there is nothing to redo"`
- US-19: When you changed a reverted file again, `/redo` asks first. If you say no, nothing changes.
  `test/stories.test.ts: "redo asks first when the user changed a reverted file again, and no leaves everything as it is"`

## Files

- US-20: When the agent creates a file, `/undo` deletes it. It also removes the directories that the agent made and that are empty now.
  `test/undo.test.ts: "undo deletes a file that the message created, and the directory that becomes empty"`
- US-21: When the agent changes a file with the `write` tool, `/undo` brings back the old content.
  `test/undo.test.ts: "undo reverts a file that the write tool changed and removes the message"`
- US-22: When the agent writes through a symbolic link, `/undo` reverts the file and keeps the link.
  `test/stories.test.ts: "a file that the write tool writes through a symbolic link is reverted and the link stays"`
- US-23: When another tool has a path argument, `/undo` reverts the file at that path.
  `test/stories.test.ts: "a custom tool with a path argument is reverted"`
- US-47: When a tool of another extension changes files and does not name them, `/undo` reverts them.
  `test/stories.test.ts: "a tool of another extension that changes files without their names is reverted"`
- US-48: When a file has no write permission, `/undo` reverts it and keeps its permissions.
  `test/files.test.ts: "a file without write permission gets the content and keeps its permissions"`
- US-49: When git stores a file in another form (a filter such as Git LFS, or converted line endings), `/undo` brings back the bytes that the file had on disk.
  `test/baseline.test.ts: "a file that a git filter converts is reported with the bytes of the disk, not with what git stores"`
- US-52: When a directory existed before your message, `/undo` keeps it, also when it is empty now.
  `test/stories.test.ts: "undo keeps an empty directory that existed before the message and removes the directories of the agent"`

## Shell commands

- US-24: When a shell command deletes a file, `/undo` brings the file back.
  `test/undo.test.ts: "undo brings back a file that a shell command deleted"`
- US-25: When a shell command changes files and does not name them, `/undo` still reverts them.
  `test/undo.test.ts: "undo reverts what a shell command changed without naming the files"`
- US-26: When a command names a file that git ignores, `/undo` reverts the file.
  `test/undo.test.ts: "a file that git ignores is reverted when a shell command names it"`
- US-27: When a command names a file outside the project, `/undo` reverts the file.
  `test/stories.test.ts: "a shell command that names a file outside the project is reverted"`
- US-28: When a shell command makes a new file larger than 2 MB, pi-undo does not save it. `/undo` leaves the file and lists it.
  `test/baseline.test.ts: "a new file that is too large is not saved and appears in the unsaved files"`
- US-29: When a scan runs, it follows `.gitignore` and skips directories such as `node_modules`.
  `test/baseline.test.ts: "a .gitignore of the project is honoured"`
- US-50: When you type `/undo` while a shell command runs, pi-undo stops the command. It reverts what the command changed before that.
  `test/stories.test.ts: "undo while a shell command runs reverts what the command changed before it was stopped"`
- US-53: When the agent removes a line from `.gitignore`, files come into view that a scan did not see before. pi-undo does not count them as new, so `/undo` does not delete them.
  `test/baseline.test.ts: "files that come into view without a change are not new, but files that the agent makes are"`
- US-54: When a program writes a file all the time, a scan can fail. pi-undo tries the scan again. It stops to scan a project only after three failed scans in a row.
  `test/baseline.test.ts: "a scan in which git crashes one time is tried again and reports the changes"`

## Your own edits

- US-30: When you changed a file and the agent did not, `/undo` does not touch it.
  `test/undo.test.ts: "undo does not touch a file that the user changed and the agent did not"`
- US-31: When you changed a file before a shell command and the command did not change it, `/undo` does not touch it.
  `test/undo.test.ts: "a manual edit before a shell command is not part of the undo"`
- US-32: When you changed a file after the agent changed it, the dialog names the file. `/undo` saves your newer content first, so `/redo` brings it back.
  `test/undo.test.ts: "the dialog names a file that changed after the message, and redo brings the newer content back"`
- US-33: When you changed files and the agent did not, `/undo` and `/redo` leave them as they are.
  `test/stories.test.ts: "files that the user changed and the agent did not are untouched by undo and by redo"`
- US-51: When you change a file while a tool asks you a question, `/undo` does not touch it.
  `test/stories.test.ts: "what the user changes while a tool asks a question is not a change of the agent"`

## Directories without git

- US-34: When the directory has no git, `/undo` reverts shell commands too.
  `test/undo.test.ts: "a shell command in a directory without git is reverted too"`
- US-35: When the directory has no git and is small, pi-undo scans the directory itself.
  `test/roots.test.ts: "the session root of a small directory without git is the directory itself"`
- US-36: When the directory has no git and is large, pi-undo does not scan it. The `/undo` text says so one time.
  `test/trees.test.ts: "a large directory without git gives a note and no changes"`

## Subagents

- US-37: When a subagent works during your message, `/undo` of the parent session reverts its changes.
  `test/stories.test.ts: "undo reverts the work of a subagent that ran during the message of its parent"`
- US-38: When a subagent works after the message of the parent ended, `/undo` reverts its changes too.
  `test/stories.test.ts: "undo reverts the work of a subagent that ran after the message of its parent ended"`

## Restart and old sessions

- US-39: When you restart pi, `/undo` still works.
  `test/stories.test.ts: "undo works after pi restarted"`
- US-40: When you restart pi, `/redo` still works.
  `test/stories.test.ts: "redo works after pi restarted"`
- US-41: When a session comes from version 0.x, `/undo` removes the message only and says that it cannot revert the files.
  `test/stories.test.ts: "a message from the old version is undone as conversation only, and the notification says so"`

## Storage

- US-42: When a file is in your git repository, pi-undo does not copy it.
  `test/baseline.test.ts: "a tracked file that equals HEAD needs no saved object before it changes"`
- US-43: When pi-undo scans a project, it never changes your git repository.
  `test/baseline.test.ts: "scans never modify the user's repository"`
- US-44: When a blob is older than `retentionDays` and nothing uses it, the daily cleanup removes it.
  `test/cleanup.test.ts: "removes an old blob that no tree refers to"`
- US-45: When `exclude` has patterns, scans skip the matching paths.
  `test/stories.test.ts: "a scan skips the paths that match the exclude patterns of the config"`
