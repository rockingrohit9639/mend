# mend

A small merge conflict resolver for macOS: the three-pane merge editor from VS Code, and nothing else. Tauri (Rust + the system web view) with CodeMirror. About 5 MB on disk, about 90 MB of memory with a file open.

## Use

- `mend` inside a repo with a merge, rebase, cherry-pick or revert in progress
- `mend path/to/repo`
- As git's merge tool:

```sh
git config --global mergetool.mend.cmd 'mend "$BASE" "$LOCAL" "$REMOTE" "$MERGED"'
git config --global mergetool.mend.trustExitCode true
git config --global merge.tool mend
```

Incoming is on the left, current on the right, the result below. Above each conflict: Accept Incoming / Accept Current, Accept Combination (both) or Ignore (keep the base). In the result you can remove or add a side, reset a conflict, or type. Complete Merge writes the file and stages it once every conflict is resolved. If some are still open, they are written back as conflict markers and the file stays unstaged. When no files are left, Continue runs `git <operation> --continue`.

Keys: ⌘S save without asking, ⌥⌘↓ / ⌥⌘↑ next / previous conflict, ⌘O open a repo, ⌘F search, ⌘Z undo.

## Develop

```sh
bun install
bun run tauri dev        # run with hot reload
bun run tauri build      # release app in src-tauri/target/release/bundle/macos
cd src-tauri && cargo test
```

`~/.local/bin/mend` links to the release binary, so a rebuild updates the command.
