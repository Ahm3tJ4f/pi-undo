# pi-undo

Undo and redo for [pi](https://github.com/earendil-works/pi). `/undo` removes your last message and reverts the files that the agent changed after it.

## Install

```bash
pi install npm:@ahm3tj4f/pi-undo
```

You can also install from git:

```bash
pi install git:github.com/ahm3tj4f/pi-undo
```

## Commands

| Command | What it does |
| ------- | ------------ |
| `/undo` | Removes your last message from the conversation. Reverts the files that the agent changed after it. Puts your message back in the editor when the editor is empty. |
| `/redo` | Brings the message and the file changes back. It works until you send a new message. |
| `/diff` | Shows what `/undo` would revert. It changes nothing. |

Each message that you send is one undo step. This includes a message that you send while the agent works. Use `/undo` again to go one message further back.

Before `/undo` changes files, it shows them and asks you. Each file has one line: `A` (added), `D` (deleted) or `M` (modified), and the line counts. The last line looks like this: `Total: +12/-3 across 4 files`.

If the agent works when you type `/undo`, pi-undo stops the agent first.

## How it works

pi-undo watches the files that the agent changes.

- The `write` and `edit` tools: pi-undo tracks every file that they change. This includes files outside the project and files that `.gitignore` lists. The limit is 64 MB for each file.
- Shell commands and other tools: pi-undo scans the project before and after. The project is the git working tree. Without git, it is the directory itself, when the directory is small: up to 10,000 files, and up to 256 MB in files of 2 MB or less. A scan follows `.gitignore`. It skips directories for dependencies and caches, such as `node_modules` and `.venv`.
- Files that a command names: pi-undo saves them before the command runs. For example, `echo x > .env` saves `.env`, even when git ignores it or when it is outside the project. The limit is 2 MB for each file.
- Other git repositories: pi-undo tracks up to 8 directory trees for each session.
- Subagents (pi-subagents): the `/undo` of the parent session reverts their changes.

pi-undo never writes to your git repository. It makes no commit, no stash and no change to the index. It works the same with and without git.

After a revert, pi-undo removes the empty directories that the agent made in the project. A directory that existed before your message stays.

A file can come into view without a change, for example when the agent removes a line from `.gitignore`. pi-undo does not count such a file as new, so `/undo` does not delete it.

Undo and redo work after you restart pi. The data is in the session file.

## What it does not track

When pi-undo cannot track a change, the `/undo` and `/diff` text says so one time.

- In a large directory without git, for example your home directory, pi-undo does not scan. It tracks only the `write` and `edit` changes and the files that commands name.
- A shell command can make a new file that is larger than 2 MB. pi-undo does not save it. `/undo` leaves the file and lists it under "Not reverted, because pi-undo did not save them".
- Git can store a file in another form than the file has on disk (Git LFS or line-ending conversion). When a shell command changes such a file and the file is larger than 2 MB, pi-undo does not save it. `/undo` lists the file. Use `git checkout -- <file>` to restore it.

Some other limits:

- You, another program or another agent can change files in the project while a shell command of the agent runs. pi-undo counts these changes as changes of the agent. The `/undo` dialog shows each file before it reverts it.
- pi-undo does not know what the tools of other extensions do. It scans the project around such a tool like around a shell command. It does not scan around a tool that has the `readOnlyHint` annotation.
- Scans do not track file names that are not valid UTF-8.
- A subagent can still run after `/undo`. It can change files again.

## Your own edits

pi-undo never touches a file that the agent did not change.

Sometimes you change a file after the agent changed it. Then the dialog says "Changed again after the message. These newer changes go away too" and lists the file. You decide. pi-undo saves your newer content first, so `/redo` brings it back.

## Configuration

The file `~/.pi/agent/pi-undo.json` is optional. It has two keys.

```json
{
  "exclude": ["dist/", "*.log"],
  "retentionDays": 30
}
```

| Key | What it does |
| --- | ------------ |
| `exclude` | A list of patterns in `.gitignore` style. Scans skip the matching paths. The patterns add to the built-in list. |
| `retentionDays` | The number of days that pi-undo keeps saved data that nothing uses. The default is 30. |

## Storage and cleanup

pi-undo keeps its data in `~/.pi/agent/pi-undo/`. All projects share one store. pi-undo does not copy files that your git repository already has.

A cleanup runs once a day. It removes data that nothing used for 30 days (or for `retentionDays`).

pi-undo writes internal errors to `~/.pi/agent/pi-undo/errors.log`. It shows no warnings while the agent works.

## Upgrade from 0.x

You do not need to do anything.

For a session that version 0.x recorded, `/undo` still removes the message. It cannot revert the files of that message, and it says so.

The old directory `~/.pi/agent/pi-undo/snapshots` can use several GB. pi-undo removes it 30 days after its last use. You can delete it by hand when no old pi session runs.

The old config keys `excludeDirectories` and `maxFiles` do not work in 1.0. Use `exclude` instead. See the [changelog](CHANGELOG.md).

## Requirements

- pi 1.7 or newer
- git 2.32 or newer
- Node 22.18 or newer
- macOS or Linux

## Development

```bash
npm install
npm run check
```

## License

MIT
