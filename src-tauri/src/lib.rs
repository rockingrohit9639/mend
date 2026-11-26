use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager, RunEvent, State};

type Result<T> = std::result::Result<T, String>;

#[derive(Serialize, Clone)]
#[serde(tag = "mode", rename_all = "camelCase")]
enum Launch {
    Repo {
        root: String,
    },
    Tool {
        base: String,
        local: String,
        remote: String,
        merged: String,
    },
    Empty,
}

#[derive(Serialize)]
struct RepoState {
    root: String,
    name: String,
    operation: Option<&'static str>,
    current: String,
    incoming: String,
    conflicts: Vec<String>,
}

#[derive(Serialize)]
struct Sides {
    merged: Option<String>,
    diff3: Option<String>,
    base: Option<String>,
    current: Option<String>,
    incoming: Option<String>,
    binary: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Side {
    Current,
    Incoming,
}

fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let out = Command::new("git")
        .current_dir(root)
        .args(args)
        .env("GIT_EDITOR", "true")
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

fn git_text(root: &Path, args: &[&str]) -> Result<String> {
    git(root, args).map(|out| String::from_utf8_lossy(&out).trim().to_string())
}

fn git_path(root: &Path, name: &str) -> Option<PathBuf> {
    git_text(root, &["rev-parse", "--git-path", name])
        .ok()
        .map(|path| root.join(path))
}

fn find_root(dir: &Path) -> Option<String> {
    git_text(dir, &["rev-parse", "--show-toplevel"]).ok()
}

fn operation(root: &Path) -> Option<&'static str> {
    [
        ("MERGE_HEAD", "merge"),
        ("rebase-merge", "rebase"),
        ("rebase-apply", "rebase"),
        ("CHERRY_PICK_HEAD", "cherry-pick"),
        ("REVERT_HEAD", "revert"),
    ]
    .into_iter()
    .find(|(name, _)| git_path(root, name).is_some_and(|path| path.exists()))
    .map(|(_, op)| op)
}

fn branch(root: &Path) -> String {
    git_text(root, &["branch", "--show-current"])
        .ok()
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "HEAD".into())
}

fn ref_name(root: &Path, rev: &str) -> String {
    git_text(root, &["name-rev", "--name-only", "--no-undefined", rev])
        .or_else(|_| git_text(root, &["rev-parse", "--short", rev]))
        .unwrap_or_else(|_| rev.into())
}

fn commit(root: &Path, rev: &str) -> String {
    git_text(root, &["log", "-1", "--format=%h %s", rev]).unwrap_or_else(|_| rev.into())
}

fn labels(root: &Path, operation: Option<&str>) -> (String, String) {
    match operation {
        Some("merge") => (branch(root), ref_name(root, "MERGE_HEAD")),
        Some("rebase") => {
            let onto = ["rebase-merge/onto", "rebase-apply/onto"]
                .iter()
                .filter_map(|name| git_path(root, name))
                .find_map(|path| fs::read_to_string(path).ok())
                .map(|sha| ref_name(root, sha.trim()))
                .unwrap_or_else(|| "upstream".into());
            (onto, commit(root, "REBASE_HEAD"))
        }
        Some("cherry-pick") => (branch(root), commit(root, "CHERRY_PICK_HEAD")),
        Some("revert") => (
            branch(root),
            format!("revert {}", commit(root, "REVERT_HEAD")),
        ),
        _ => ("Current".into(), "Incoming".into()),
    }
}

fn diff3(
    dir: &Path,
    base: &Option<Vec<u8>>,
    current: &Option<Vec<u8>>,
    incoming: &Option<Vec<u8>>,
) -> Option<Vec<u8>> {
    let (base, current, incoming) = (base.as_deref()?, current.as_deref()?, incoming.as_deref()?);
    let scratch = std::env::temp_dir().join(format!("mend-{}", std::process::id()));
    fs::create_dir_all(&scratch).ok()?;
    let files =
        [("current", current), ("base", base), ("incoming", incoming)].map(|(name, bytes)| {
            let path = scratch.join(name);
            fs::write(&path, bytes).map(|_| path)
        });
    let [current, base, incoming] = files.map(|file| file.ok());
    let out = Command::new("git")
        .current_dir(dir)
        .args([
            "merge-file",
            "-p",
            "--zdiff3",
            "-L",
            "current",
            "-L",
            "base",
            "-L",
            "incoming",
        ])
        .args([current?, base?, incoming?])
        .output()
        .ok()?;
    fs::remove_dir_all(&scratch).ok();
    Some(out.stdout).filter(|bytes| !bytes.is_empty())
}

fn sides(raw: [Option<Vec<u8>>; 4], diff3: Option<Vec<u8>>) -> Sides {
    let binary = raw
        .iter()
        .flatten()
        .any(|bytes| bytes.contains(&0) || std::str::from_utf8(bytes).is_err());
    let [merged, base, current, incoming] = raw.map(|bytes| {
        bytes.map(|bytes| match binary {
            true => String::new(),
            false => String::from_utf8(bytes).unwrap_or_default(),
        })
    });
    Sides {
        merged,
        diff3: diff3
            .filter(|_| !binary)
            .and_then(|bytes| String::from_utf8(bytes).ok()),
        base,
        current,
        incoming,
        binary,
    }
}

fn stage(root: &Path, number: u8, path: &str) -> Option<Vec<u8>> {
    git(root, &["show", &format!(":{number}:{path}")]).ok()
}

#[tauri::command]
fn launch(launch: State<Launch>) -> Launch {
    launch.inner().clone()
}

#[tauri::command]
fn open_repo(path: String) -> Result<String> {
    find_root(Path::new(&path)).ok_or_else(|| format!("{path} is not inside a git repository"))
}

#[tauri::command]
fn repo_state(root: String) -> Result<RepoState> {
    let dir = Path::new(&root);
    let out = git(dir, &["diff", "--name-only", "--diff-filter=U", "-z"])?;
    let mut conflicts: Vec<String> = String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(String::from)
        .collect();
    conflicts.dedup();
    let operation = operation(dir);
    let (current, incoming) = labels(dir, operation);
    let name = dir
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| root.clone());
    Ok(RepoState {
        root,
        name,
        operation,
        current,
        incoming,
        conflicts,
    })
}

#[tauri::command]
fn load_conflict(root: String, path: String) -> Sides {
    let dir = Path::new(&root);
    let [base, current, incoming] = [1, 2, 3].map(|number| stage(dir, number, &path));
    let merged = diff3(dir, &base, &current, &incoming);
    sides(
        [fs::read(dir.join(&path)).ok(), base, current, incoming],
        merged,
    )
}

#[tauri::command]
fn save_conflict(root: String, path: String, content: String, resolved: bool) -> Result<()> {
    let dir = Path::new(&root);
    fs::write(dir.join(&path), content).map_err(|e| e.to_string())?;
    if resolved {
        git(dir, &["add", "--", &path])?;
    }
    Ok(())
}

#[tauri::command]
fn take_side(root: String, path: String, side: Side) -> Result<()> {
    let dir = Path::new(&root);
    let (number, flag) = match side {
        Side::Current => (2, "--ours"),
        Side::Incoming => (3, "--theirs"),
    };
    match stage(dir, number, &path) {
        Some(_) => {
            git(dir, &["checkout", flag, "--", &path])?;
            git(dir, &["add", "--", &path])?;
        }
        None => {
            git(dir, &["rm", "--quiet", "--", &path])?;
        }
    }
    Ok(())
}

#[tauri::command]
fn run_operation(root: String, action: String) -> Result<String> {
    let dir = Path::new(&root);
    let op = operation(dir).ok_or("no merge, rebase, cherry-pick or revert in progress")?;
    git_text(dir, &[op, &format!("--{action}")])
}

#[tauri::command]
fn load_tool(base: String, local: String, remote: String, merged: String) -> Sides {
    let [merged, base, current, incoming] =
        [merged, base, local, remote].map(|path| fs::read(path).ok());
    let rebuilt = diff3(Path::new("."), &base, &current, &incoming);
    sides([merged, base, current, incoming], rebuilt)
}

#[tauri::command]
fn save_tool(app: AppHandle, merged: String, content: String, resolved: bool) -> Result<()> {
    fs::write(merged, content).map_err(|e| e.to_string())?;
    if resolved {
        app.exit(0);
    }
    Ok(())
}

#[tauri::command]
fn take_tool_side(app: AppHandle, source: String, merged: String) -> Result<()> {
    fs::copy(source, merged).map_err(|e| e.to_string())?;
    app.exit(0);
    Ok(())
}

fn launch_from_args() -> Launch {
    let args: Vec<String> = std::env::args()
        .skip(1)
        .filter(|arg| !arg.starts_with("-psn"))
        .collect();
    match args.as_slice() {
        [base, local, remote, merged] => Launch::Tool {
            base: base.clone(),
            local: local.clone(),
            remote: remote.clone(),
            merged: merged.clone(),
        },
        [dir] => find_root(Path::new(dir)).map_or(Launch::Empty, |root| Launch::Repo { root }),
        _ => std::env::current_dir()
            .ok()
            .and_then(|dir| find_root(&dir))
            .map_or(Launch::Empty, |root| Launch::Repo { root }),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(launch_from_args())
        .invoke_handler(tauri::generate_handler![
            launch,
            open_repo,
            repo_state,
            load_conflict,
            save_conflict,
            take_side,
            run_operation,
            load_tool,
            save_tool,
            take_tool_side,
        ])
        .build(tauri::generate_context!())
        .expect("error while building mend")
        .run(|app, event| {
            if let RunEvent::ExitRequested { code: None, .. } = event
                && matches!(*app.state::<Launch>(), Launch::Tool { .. })
            {
                app.exit(1);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sh(dir: &Path, args: &[&str]) {
        let status = Command::new("git").current_dir(dir).args(args).status().unwrap();
        assert!(status.success(), "git {args:?}");
    }

    fn conflicted_repo(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mend-test-{name}-{}", std::process::id()));
        fs::remove_dir_all(&dir).ok();
        fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-q", "-b", "main"]);
        sh(&dir, &["config", "user.email", "test@example.com"]);
        sh(&dir, &["config", "user.name", "test"]);
        fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        fs::write(dir.join("gone.txt"), "keep me\n").unwrap();
        sh(&dir, &["add", "-A"]);
        sh(&dir, &["commit", "-qm", "base"]);
        sh(&dir, &["checkout", "-qb", "feature"]);
        fs::write(dir.join("a.txt"), "one\nTWO feature\nthree\n").unwrap();
        fs::write(dir.join("gone.txt"), "changed on feature\n").unwrap();
        sh(&dir, &["commit", "-qam", "feature"]);
        sh(&dir, &["checkout", "-q", "main"]);
        fs::write(dir.join("a.txt"), "one\nTWO main\nthree\n").unwrap();
        sh(&dir, &["rm", "-q", "gone.txt"]);
        sh(&dir, &["commit", "-qam", "main"]);
        Command::new("git").current_dir(&dir).args(["merge", "-q", "feature"]).output().unwrap();
        dir
    }

    #[test]
    fn resolves_a_merge_end_to_end() {
        let dir = conflicted_repo("merge");
        let root = find_root(&dir).unwrap();

        let state = repo_state(root.clone()).unwrap();
        assert_eq!(state.operation, Some("merge"));
        assert_eq!(state.current, "main");
        assert_eq!(state.incoming, "feature");
        assert_eq!(state.conflicts, vec!["a.txt", "gone.txt"]);

        let sides = load_conflict(root.clone(), "a.txt".into());
        assert_eq!(sides.base.as_deref(), Some("one\ntwo\nthree\n"));
        assert_eq!(sides.current.as_deref(), Some("one\nTWO main\nthree\n"));
        assert_eq!(sides.incoming.as_deref(), Some("one\nTWO feature\nthree\n"));
        assert!(sides.merged.unwrap().contains("<<<<<<< HEAD"));
        assert!(sides.diff3.unwrap().contains("||||||| base\ntwo\n"));

        let gone = load_conflict(root.clone(), "gone.txt".into());
        assert!(gone.current.is_none());
        assert_eq!(gone.incoming.as_deref(), Some("changed on feature\n"));

        save_conflict(root.clone(), "a.txt".into(), "one\nTWO both\nthree\n".into(), true).unwrap();
        take_side(root.clone(), "gone.txt".into(), Side::Current).unwrap();
        assert!(repo_state(root.clone()).unwrap().conflicts.is_empty());
        assert!(!dir.join("gone.txt").exists());

        run_operation(root.clone(), "continue".into()).unwrap();
        assert_eq!(repo_state(root.clone()).unwrap().operation, None);
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "one\nTWO both\nthree\n");
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn aborts_a_merge() {
        let dir = conflicted_repo("abort");
        let root = find_root(&dir).unwrap();
        run_operation(root.clone(), "abort".into()).unwrap();
        let state = repo_state(root).unwrap();
        assert_eq!(state.operation, None);
        assert!(state.conflicts.is_empty());
        fs::remove_dir_all(dir).ok();
    }
}
