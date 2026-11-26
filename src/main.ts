import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, open } from "@tauri-apps/plugin-dialog";
import { parseConflicts, type Side, preferRebuilt, wholeFileConflict } from "./conflicts";
import { createMergeEditor, type MergeEditor } from "./merge-view";

type Operation = "merge" | "rebase" | "cherry-pick" | "revert";

interface ToolLaunch {
  mode: "tool";
  base: string;
  local: string;
  remote: string;
  merged: string;
}

type Launch = { mode: "repo"; root: string } | ToolLaunch | { mode: "empty" };

interface RepoState {
  root: string;
  name: string;
  operation: Operation | null;
  current: string;
  incoming: string;
  conflicts: string[];
}

interface Sides {
  merged: string | null;
  diff3: string | null;
  base: string | null;
  current: string | null;
  incoming: string | null;
  binary: boolean;
}

interface OpenFile {
  path: string;
  labels: Record<Side, string>;
  sides: Sides;
  save(content: string, resolved: boolean): Promise<void>;
  take(side: Side): Promise<void>;
  reload(): Promise<void>;
}

const OPERATION_VERB: Record<Operation, string> = {
  merge: "Merging",
  rebase: "Rebasing",
  "cherry-pick": "Cherry-picking",
  revert: "Reverting",
};
const RECENT_KEY = "mend.recent";

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const context = $("context");
const actions = $("actions");
const sidebar = $("sidebar");
const main = $("main");
const toasts = $("toasts");

const app = {
  repo: null as RepoState | null,
  resolved: new Set<string>(),
  file: null as OpenFile | null,
  wholeFile: false,
  editor: null as MergeEditor | null,
};

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const basename = (path: string) => path.split("/").pop() ?? path;
const dirname = (path: string) => path.split("/").slice(0, -1).join("/");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function toast(message: string, kind: "info" | "error" = "info") {
  const node = document.createElement("div");
  node.className = `toast toast-${kind}`;
  node.textContent = message;
  toasts.append(node);
  setTimeout(() => node.remove(), kind === "error" ? 7000 : 2600);
}

async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    toast(String(error), "error");
    return undefined;
  }
}

function readRecent(): string[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
  } catch {
    return [];
  }
}

function rememberRecent(root: string) {
  try {
    const recent = [root, ...readRecent().filter((path) => path !== root)].slice(0, 8);
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  } catch {}
}

function actionButton(label: string, className: string, run: () => void, title = "") {
  const node = document.createElement("button");
  node.className = `btn ${className}`;
  node.textContent = label;
  node.title = title;
  node.onclick = run;
  return node;
}

async function confirmDiscard() {
  if (!app.editor?.status().dirty) return true;
  return ask(`Discard unsaved changes in ${basename(app.file?.path ?? "this file")}?`, {
    title: "Unsaved changes",
    kind: "warning",
    okLabel: "Discard",
  });
}

function closeEditor() {
  app.editor?.destroy();
  app.editor = null;
  app.file = null;
}

function renderContext() {
  const repo = app.repo;
  if (!repo) {
    context.innerHTML = app.file ? `<span class="repo">${escape(basename(app.file.path))}</span>` : "";
    return;
  }
  const phrase = repo.operation
    ? `<span class="op">${OPERATION_VERB[repo.operation]} <b class="incoming">${escape(repo.incoming)}</b> ${
        repo.operation === "rebase" ? "onto" : "into"
      } <b class="current">${escape(repo.current)}</b></span>`
    : "";
  context.innerHTML = `<span class="repo" title="${escape(repo.root)}">${escape(repo.name)}</span>${phrase}`;
}

function renderActions() {
  const repo = app.repo;
  actions.replaceChildren();
  if (repo?.operation) {
    const blocked = repo.conflicts.length > 0;
    const proceed = actionButton(
      `Continue ${repo.operation}`,
      blocked ? "" : "btn-primary",
      continueOperation,
      blocked ? "Resolve every file first" : "",
    );
    proceed.disabled = blocked;
    actions.append(actionButton(`Abort ${repo.operation}`, "", abortOperation), proceed);
  }
  if (repo) actions.append(actionButton("↻", "btn-icon", () => refreshRepo(), "Refresh"));
  if (repo || !app.file) actions.append(actionButton("Open…", "", pickRepo, "Open repository (⌘O)"));
}

function renderSidebar() {
  const repo = app.repo;
  if (!repo) {
    sidebar.replaceChildren();
    return;
  }
  const item = (path: string, resolved: boolean) => `
    <li class="file ${resolved ? "is-resolved" : ""} ${app.file?.path === path ? "is-active" : ""}" data-path="${escape(path)}" title="${escape(path)}">
      <span class="file-icon">${resolved ? "✓" : "!"}</span>
      <span class="file-name">${escape(basename(path))}</span>
      <span class="file-dir">${escape(dirname(path))}</span>
    </li>`;
  const resolved = [...app.resolved].filter((path) => !repo.conflicts.includes(path));
  sidebar.innerHTML = `
    <div class="side-title">Conflicts <span class="count">${repo.conflicts.length}</span></div>
    <ul class="files">${repo.conflicts.map((path) => item(path, false)).join("")}</ul>
    ${
      resolved.length
        ? `<div class="side-title">Resolved <span class="count">${resolved.length}</span></div>
           <ul class="files">${resolved.map((path) => item(path, true)).join("")}</ul>`
        : ""
    }`;
  for (const node of sidebar.querySelectorAll<HTMLElement>(".file:not(.is-resolved)")) {
    node.onclick = () => openRepoFile(node.dataset.path ?? "");
  }
}

function renderEmpty(title: string, detail: string, buttons: HTMLElement[]) {
  main.innerHTML = `<div class="empty"><h1>${escape(title)}</h1><p>${detail}</p><div class="empty-actions"></div></div>`;
  main.querySelector(".empty-actions")?.append(...buttons);
}

function renderWelcome() {
  renderEmpty("mend", "Resolve merge conflicts. Open a repository with a merge, rebase or cherry-pick in progress.", [
    actionButton("Open repository…", "btn-primary", pickRepo),
  ]);
  const recent = readRecent();
  if (recent.length === 0) return;
  const list = document.createElement("ul");
  list.className = "recent";
  for (const root of recent) {
    const node = document.createElement("li");
    node.innerHTML = `<b>${escape(basename(root))}</b><span>${escape(root)}</span>`;
    node.onclick = () => openRepo(root);
    list.append(node);
  }
  main.querySelector(".empty")?.append(list);
}

function renderRepoDone() {
  const repo = app.repo;
  if (!repo) return renderWelcome();
  if (!repo.operation) {
    return renderEmpty("No conflicts", `<code>${escape(repo.root)}</code> has nothing to resolve.`, [
      actionButton("Refresh", "", () => refreshRepo()),
    ]);
  }
  renderEmpty("All conflicts resolved", `Every file is staged. Continue the ${repo.operation} to commit it.`, [
    actionButton(`Continue ${repo.operation}`, "btn-primary", continueOperation),
    actionButton(`Abort ${repo.operation}`, "", abortOperation),
  ]);
}

function updateCounter() {
  const counter = main.querySelector(".counter");
  const editor = app.editor;
  if (!counter || !editor) return;
  const { total, unresolved, dirty } = editor.status();
  counter.className = `counter ${unresolved === 0 ? "is-done" : ""}`;
  counter.textContent =
    unresolved === 0 ? "No Remaining Conflicts" : `${plural(unresolved, "Conflict")} Remaining`;
  counter.setAttribute("title", `${total - unresolved} of ${plural(total, "conflict")} resolved`);
  main.querySelector(".complete")?.classList.toggle("is-dirty", dirty);
}

function paneHead(side: Side, label: string, deleted: boolean) {
  const title = side === "current" ? "Current" : "Incoming";
  const mark = deleted ? `<span class="deleted">deleted</span>` : "";
  return `<div class="pane-head"><span class="tag tag-${side}">${title}</span><span class="ref">${escape(label)}</span>${mark}<span class="grow"></span><button class="icon" data-action="all-${side}" title="Accept all from ${title}">✓✓</button></div>`;
}

function renderBinary(file: OpenFile) {
  const suffix = (side: Side) => (file.sides[side] === null ? " (delete file)" : "");
  renderEmpty("Binary file", `<code>${escape(file.path)}</code> cannot be merged line by line. Pick one version.`, [
    actionButton(`Keep current${suffix("current")}`, "", () => takeSide("current")),
    actionButton(`Take incoming${suffix("incoming")}`, "", () => takeSide("incoming")),
  ]);
}

async function showFile(file: OpenFile) {
  closeEditor();
  app.file = file;
  renderSidebar();
  renderContext();
  if (file.sides.binary) return renderBinary(file);

  const marked = parseConflicts(file.sides.merged ?? "");
  app.wholeFile = marked === null;
  const segments = marked
    ? preferRebuilt(marked, parseConflicts(file.sides.diff3 ?? ""))
    : wholeFileConflict(file.sides.current ?? "", file.sides.incoming ?? "", file.sides.base);
  const language = (await LanguageDescription.matchFilename(languages, basename(file.path))?.load()) ?? null;

  main.innerHTML = `
    <section class="merge">
      <div class="pane pane-incoming">${paneHead("incoming", file.labels.incoming, file.sides.incoming === null)}<div class="editor" data-host="incoming"></div></div>
      <div class="pane pane-current">${paneHead("current", file.labels.current, file.sides.current === null)}<div class="editor" data-host="current"></div></div>
      <div class="pane pane-result">
        <div class="pane-head">
          <span class="tag tag-result">Result</span>
          <span class="ref path">${escape(file.path)}</span>
          <span class="grow"></span>
          <span class="counter"></span>
          <button class="icon" data-action="previous" title="Previous conflict (⌥⌘↑)">↑</button>
          <button class="icon" data-action="next" title="Next conflict (⌥⌘↓)">↓</button>
          <button class="icon" data-action="reset" title="Reset result">↺</button>
        </div>
        <div class="editor" data-host="result"></div>
        <button class="btn btn-primary complete" data-action="complete" title="Save and stage (⌘S saves without staging)">Complete Merge</button>
      </div>
    </section>`;

  const host = (name: string) => main.querySelector(`[data-host="${name}"]`) as HTMLElement;
  const editor = createMergeEditor(
    { incoming: host("incoming"), current: host("current"), result: host("result") },
    segments,
    language,
    updateCounter,
  );
  app.editor = editor;
  const handlers: Record<string, () => void> = {
    previous: editor.previous,
    next: editor.next,
    "all-incoming": () => editor.acceptAll("incoming"),
    "all-current": () => editor.acceptAll("current"),
    reset: resetFile,
    complete,
  };
  for (const node of main.querySelectorAll<HTMLElement>("[data-action]")) {
    node.onclick = handlers[node.dataset.action ?? ""];
  }
  updateCounter();
}

async function save() {
  const { file, editor } = app;
  if (!file || !editor) return;
  const { unresolved } = editor.status();
  if (app.wholeFile) {
    if (unresolved > 0) return toast("Pick current, incoming or both first");
    const [region] = editor.regions();
    const [side] = region.accepted;
    if (!region.edited && region.accepted.length === 1 && file.sides[side] === null) return takeSide(side);
  }
  const saved = await attempt(() => file.save(editor.content(), unresolved === 0).then(() => true));
  if (!saved) return;
  if (unresolved > 0) {
    toast(`Saved · ${plural(unresolved, "conflict")} still open`);
    return file.reload();
  }
  toast(`Resolved ${basename(file.path)}`);
  await afterResolve(file.path);
}

async function complete() {
  const unresolved = app.editor?.status().unresolved ?? 0;
  if (unresolved > 0 && !app.wholeFile) {
    const sure = await ask(`${plural(unresolved, "conflict")} not resolved yet. Save them as conflict markers and keep the file unstaged?`, {
      title: "Complete merge",
      kind: "warning",
      okLabel: "Save",
    });
    if (!sure) return;
  }
  await save();
}

async function resetFile() {
  if (await confirmDiscard()) await app.file?.reload();
}

async function takeSide(side: Side) {
  const file = app.file;
  if (!file) return;
  const done = await attempt(() => file.take(side).then(() => true));
  if (!done) return;
  toast(`Took ${side} for ${basename(file.path)}`);
  await afterResolve(file.path);
}

async function afterResolve(path: string) {
  if (!app.repo) return;
  app.resolved.add(path);
  closeEditor();
  await refreshRepo();
}

async function refreshRepo(openNext = true) {
  const root = app.repo?.root;
  if (!root) return;
  const repo = await attempt(() => invoke<RepoState>("repo_state", { root }));
  if (!repo) return;
  app.repo = repo;
  renderContext();
  renderActions();
  renderSidebar();
  if (!openNext || app.file) return;
  const next = repo.conflicts[0];
  if (next) await openRepoFile(next);
  else renderRepoDone();
}

async function openRepoFile(path: string) {
  const repo = app.repo;
  if (!repo || !(await confirmDiscard())) return;
  const sides = await attempt(() => invoke<Sides>("load_conflict", { root: repo.root, path }));
  if (!sides) return;
  await showFile({
    path,
    sides,
    labels: { current: repo.current, incoming: repo.incoming },
    save: (content, resolved) => invoke("save_conflict", { root: repo.root, path, content, resolved }),
    take: (side) => invoke("take_side", { root: repo.root, path, side }),
    reload: async () => {
      closeEditor();
      await openRepoFile(path);
    },
  });
}

async function openRepo(path: string) {
  if (!(await confirmDiscard())) return;
  const root = await attempt(() => invoke<string>("open_repo", { path }));
  if (!root) return;
  rememberRecent(root);
  closeEditor();
  app.resolved.clear();
  app.repo = { root, name: basename(root), operation: null, current: "", incoming: "", conflicts: [] };
  await refreshRepo();
}

async function pickRepo() {
  const path = await open({ directory: true, title: "Open repository" });
  if (typeof path === "string") await openRepo(path);
}

async function runOperation(action: "continue" | "abort") {
  const repo = app.repo;
  if (!repo?.operation) return;
  const output = await attempt(() => invoke<string>("run_operation", { root: repo.root, action }));
  if (output === undefined) return;
  toast(output.split("\n").at(-1) || `${repo.operation} ${action === "abort" ? "aborted" : "continued"}`);
  closeEditor();
  app.resolved.clear();
  await refreshRepo();
}

async function continueOperation() {
  if (await confirmDiscard()) await runOperation("continue");
}

async function abortOperation() {
  const operation = app.repo?.operation;
  if (!operation) return;
  const sure = await ask(`Abort the ${operation}? Every resolution made so far is thrown away.`, {
    title: `Abort ${operation}`,
    kind: "warning",
    okLabel: "Abort",
  });
  if (sure) await runOperation("abort");
}

async function openTool(launch: ToolLaunch) {
  document.body.classList.add("is-tool");
  const sides = await attempt(() => invoke<Sides>("load_tool", { ...launch }));
  if (!sides) return;
  await showFile({
    path: launch.merged,
    sides,
    labels: { current: "LOCAL", incoming: "REMOTE" },
    save: (content, resolved) => invoke("save_tool", { merged: launch.merged, content, resolved }),
    take: (side) =>
      invoke("take_tool_side", { source: side === "current" ? launch.local : launch.remote, merged: launch.merged }),
    reload: () => openTool(launch),
  });
}

window.addEventListener("keydown", (event) => {
  if (!event.metaKey) return;
  const shortcuts: Record<string, (() => void) | undefined> = {
    s: save,
    o: app.repo || !app.file ? pickRepo : undefined,
    ArrowDown: event.altKey ? app.editor?.next : undefined,
    ArrowUp: event.altKey ? app.editor?.previous : undefined,
  };
  const action = shortcuts[event.key];
  if (!action) return;
  event.preventDefault();
  action();
});

getCurrentWindow().onFocusChanged(({ payload: focused }) => {
  if (focused && app.repo) refreshRepo(false);
});

const launch = await invoke<Launch>("launch");
renderActions();
if (launch.mode === "tool") await openTool(launch);
else if (launch.mode === "repo") await openRepo(launch.root);
else renderWelcome();
