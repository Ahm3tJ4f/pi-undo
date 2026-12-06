# Changelog

## 1.0.0

Version 1.0 is a rewrite. You do not need to change anything to upgrade.

### Changed

- pi-undo works in every directory, including your home directory. There it tracks the `write` and `edit` changes and the files that commands name.
- A scan of a git project takes about 10 ms. Version 0.x needed 55 to 1500 ms for each message. In the home directory, 0.x needed about 1.4 s for each message. Version 1.0 does not scan there.
- pi-undo shows no warnings while the agent works. Problems appear one time in the `/undo` and `/diff` text.
- The storage is small. pi-undo does not copy files that your git repository already has.
- `/undo` asks you only when files change.
- The `/undo` of the parent session reverts the changes of subagents.
- A shell command that names a gitignored file, such as `echo x > .env`, can now be undone.
- Each message that you send is one undo step. This includes a message that you send while the agent works.
- The config file has two keys: `exclude` and `retentionDays`. The keys `excludeDirectories` and `maxFiles` do not work any more.
- For a session that version 0.x recorded, `/undo` removes the message but cannot revert its files. It says so. pi-undo removes the old directory `~/.pi/agent/pi-undo/snapshots` 30 days after its last use.

## 0.5.0

This release fixes `/undo` that rolled back the conversation but not the files.

### Breaking

- `/undo` and `/redo` restore every file that the message changed. Before, they restored only the files that the `write` and `edit` tools touched. Files changed by bash, by formatters, or by subagents stayed changed.
- The file attribution journal is removed. The daily gc deletes the old journal directory.
- The `ShadowGit` constructor takes an options object. The `SnapshotRepo` interface changed. This affects code that imports these modules only.

### Fixed

- Two undos in a row failed when you changed any file by hand between the two messages.
- A restore that failed in the middle did not roll back.
- A rollback now goes back to the real state before the undo. Before, it went back to the old snapshot and lost your manual edits.
- A command that ran just after the agent stopped could undo the wrong message. pi marks the session idle before the extension records the checkpoint. Commands now wait for the checkpoint.
- Runs that an extension starts with a custom message now get a checkpoint.
- A run whose `agent_settled` event never arrived merged with the next run.
- In a subdirectory of a git repository, the first snapshot counted every file of the repository. In a large monorepo, snapshots stopped.
- `/diff` stopped a running agent.
- gc deleted snapshots after 7 days. Snapshots now stay for `retentionDays` (default 30).
- A redo after a jump in the session tree applied a stale message.
- Large file names with gitignore special characters, like `[draft].bin`, became patterns.
- Undo left empty directories behind.

### Added

- `retentionDays` in `pi-undo.json`.
- The first message of a session can be undone.
- When the snapshots of a message are missing, or the snapshot failed, `/undo` tells you why. It then offers to undo the conversation only.
- One dialog shows the changes, the manual edits that the undo overwrites, and the files that it cannot restore.
- A warning for new files over 2 MB, which pi-undo does not snapshot.
- Object reuse for linked git worktrees.
- Git commands retry when a second pi process holds the index lock.

## 0.4.0

- Undo restored only files that the session edited with its file tools.

## 0.3.0

- `excludeDirectories` entries are full gitignore glob patterns.

## 0.2.0

- One editable config file with defaults.
