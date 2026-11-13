import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { Daemon } from "./daemon";
import {
  ConfigError,
  Folder,
  Profile,
  TEMPLATE,
  isIgnored,
  parseConfig,
  locate,
  setAutoSyncInText,
  toSshProfile,
} from "./config";

const CONFIG_REL = ".vscode/syncui.json";
const SELECTED_KEY = "syncui.selectedProfile";

interface ConnectionInfo {
  id: string;
  user: string;
  home: string;
  arch: string;
  hostKey: string;
  rsyncReady: boolean;
  agentReady: boolean;
  message: string;
}
interface DiffEntry {
  relPath: string;
  action: "upload" | "download" | "deleteLocal" | "deleteRemote" | "conflict" | "same";
  localSize: number | null;
  remoteSize: number | null;
  localMtime: number | null;
  remoteMtime: number | null;
  newer: "local" | "remote" | null;
}
interface CompareResult {
  comparisonId?: string | null;
  entries: DiffEntry[];
}
interface SyncResult {
  uploaded: number;
  downloaded: number;
  failed: number;
  skipped: number;
  cancelled: boolean;
  errors: string[];
  bytesCopied: number;
  elapsedSeconds: number;
}
interface UploadResult {
  uploaded: string[];
  unchanged: string[];
  conflicts: DiffEntry[];
  missing: string[];
  bytesCopied: number;
  errors: string[];
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024).toFixed(1)} KB`;
}

class SyncController implements vscode.Disposable {
  private readonly output = vscode.window.createOutputChannel("SyncUI");
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  private readonly quick = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  private readonly daemon: Daemon;
  private readonly disposables: vscode.Disposable[] = [];
  private profiles: Profile[] = [];
  private configError: string | null = null;
  private workspaceRoot: string | null = null;
  private connected: ConnectionInfo | null = null;
  private connecting: Promise<ConnectionInfo> | null = null;
  private passwordUsed = false;
  private passphraseUsed = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private busy = 0;
  private panel: vscode.WebviewPanel | null = null;
  private panelReady = false;
  private pendingPanelCompare = false;
  /** Folder pair shown in the comparison window. */
  private panelFolder = 0;
  private saveQueue = new Map<Folder, Set<string>>();
  private saveTimer: NodeJS.Timeout | null = null;
  private uploading: Thenable<void> = Promise.resolve();
  private readonly remoteDocs = new Map<string, string>();
  private readonly remoteDocEmitter = new vscode.EventEmitter<vscode.Uri>();

  constructor(private readonly context: vscode.ExtensionContext) {
    const root = context.extensionPath;
    const configDir = context.globalStorageUri.fsPath;
    fs.mkdirSync(configDir, { recursive: true });
    const binary = path.join(root, "bin", "syncui-daemon");
    // VSIX extraction does not always keep the executable bit.
    try {
      fs.chmodSync(binary, 0o755);
    } catch {
      /* read-only install: rely on existing mode */
    }
    this.daemon = new Daemon(
      binary,
      ["--config-dir", configDir, "--resource-dir", path.join(root, "resources")],
      (line) => this.output.appendLine(line)
    );
    this.daemon.on("event", (event: string, payload: any) => this.onDaemonEvent(event, payload));
    this.daemon.on("exit", (reason: string) => {
      this.output.appendLine(reason);
      this.setConnected(null);
    });
    this.status.command = "syncui.selectProfile";
    this.quick.command = "syncui.quickSync";
    this.quick.text = "$(sync) 同步";
    this.quick.tooltip = "SyncUI 快速同步（按配置的 mode 上传/下载，不打开窗口）";

    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.workspace.workspaceFolders?.[0] ?? "", CONFIG_REL)
    );
    watcher.onDidChange(() => this.reload(true));
    watcher.onDidCreate(() => this.reload(true));
    watcher.onDidDelete(() => this.reload(true));

    this.disposables.push(
      this.output,
      this.status,
      this.quick,
      watcher,
      vscode.workspace.registerTextDocumentContentProvider("syncui-remote", {
        onDidChange: this.remoteDocEmitter.event,
        provideTextDocumentContent: (uri) => this.remoteDocs.get(uri.toString()) ?? "",
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => this.onSave(doc)),
      vscode.commands.registerCommand("syncui.openPanel", () => this.openPanel(false)),
      vscode.commands.registerCommand("syncui.quickSync", () => this.quickSync()),
      vscode.commands.registerCommand("syncui.toggleAutoSync", () => this.toggleAutoSync()),
      vscode.commands.registerCommand("syncui.uploadFile", (uri?: vscode.Uri, all?: vscode.Uri[]) =>
        this.uploadCommand(uri, all)
      ),
      vscode.commands.registerCommand("syncui.selectProfile", () => this.selectProfile()),
      vscode.commands.registerCommand("syncui.createConfig", () => this.createConfig()),
      vscode.commands.registerCommand("syncui.deployAgent", () => this.deployAgent()),
      vscode.commands.registerCommand("syncui.disconnect", () => this.disconnect()),
      vscode.commands.registerCommand("syncui.showLog", () => this.output.show())
    );
    this.reload(false);
  }

  // ---------- configuration ----------

  private get profile(): Profile | undefined {
    const name = this.context.workspaceState.get<string>(SELECTED_KEY);
    return this.profiles.find((p) => p.name === name) ?? this.profiles[0];
  }

  private configPath(): string | null {
    return this.workspaceRoot ? path.join(this.workspaceRoot, CONFIG_REL) : null;
  }

  private reload(fromWatcher: boolean) {
    const previous = this.profile;
    this.workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
    const file = this.configPath();
    this.profiles = [];
    this.configError = null;
    if (file && fs.existsSync(file)) {
      try {
        this.profiles = parseConfig(fs.readFileSync(file, "utf8"), this.workspaceRoot!);
      } catch (e) {
        this.configError = e instanceof ConfigError ? e.message : String(e);
        if (fromWatcher) vscode.window.showErrorMessage(`SyncUI：${this.configError}`);
      }
    }
    void vscode.commands.executeCommand("setContext", "syncui.hasConfig", this.profiles.length > 0);
    const current = this.profile;
    // Connection parameters changed: the old SSH master must not be reused.
    if (
      this.connected &&
      (!current || !previous || current.id !== previous.id || JSON.stringify(toSshProfile(current)) !== JSON.stringify(toSshProfile(previous)))
    ) {
      void this.disconnect(true);
    }
    this.updateStatus();
    this.pushProfileToPanel(false);
  }

  private updateStatus() {
    const p = this.profile;
    if (!p) {
      if (this.configError) {
        this.status.text = "$(error) SyncUI";
        this.status.tooltip = this.configError;
        this.status.command = "syncui.createConfig";
        this.status.show();
      } else this.status.hide();
      this.quick.hide();
      return;
    }
    this.status.command = "syncui.selectProfile";
    const icon = this.busy > 0 ? "$(loading~spin)" : this.connected ? "$(vm-active)" : "$(vm-outline)";
    this.status.text = `${icon} ${p.name}${p.autoSync ? " $(zap)" : ""}`;
    const t = new vscode.MarkdownString(undefined, true);
    t.appendMarkdown(`**SyncUI · ${p.name}**\n\n`);
    t.appendMarkdown(`${p.username ? p.username + "@" : ""}${p.host}${p.port ? ":" + p.port : ""}\n\n`);
    for (const f of p.folders) t.appendMarkdown(`- \`${this.displayLocal(f)}\` ⇄ \`${f.remotePath}\`\n`);
    t.appendMarkdown("\n");
    t.appendMarkdown(`模式：${p.mode}　状态：${this.connected ? "已连接" : "未连接"}\n\n`);
    t.appendMarkdown(`保存自动同步：${p.autoSync ? "开启" : "关闭"}（[切换](command:syncui.toggleAutoSync)）`);
    t.isTrusted = true;
    this.status.tooltip = t;
    this.status.show();
    this.quick.show();
  }

  private requireProfile(): Profile | undefined {
    const p = this.profile;
    if (p) return p;
    const msg = this.configError ?? `未找到 ${CONFIG_REL}`;
    void vscode.window.showWarningMessage(`SyncUI：${msg}`, "创建配置").then((pick) => {
      if (pick) void this.createConfig();
    });
    return undefined;
  }

  private async createConfig() {
    const file = this.configPath();
    if (!file) {
      vscode.window.showErrorMessage("SyncUI：请先打开一个工作区文件夹");
      return;
    }
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, TEMPLATE);
      this.warnGitignore();
    }
    await vscode.window.showTextDocument(vscode.Uri.file(file));
  }

  private warnGitignore() {
    if (!this.workspaceRoot) return;
    const gi = path.join(this.workspaceRoot, ".gitignore");
    const text = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8") : "";
    if (/^\/?\.vscode\/(syncui\.json)?\s*$/m.test(text) || /^\/?\.vscode\/?\s*$/m.test(text)) return;
    void vscode.window
      .showInformationMessage("syncui.json 可能包含明文密码，建议加入 .gitignore。", "加入 .gitignore")
      .then((pick) => {
        if (!pick) return;
        const sep = text && !text.endsWith("\n") ? "\n" : "";
        fs.appendFileSync(gi, `${sep}.vscode/syncui.json\n`);
      });
  }

  private async selectProfile() {
    if (this.profiles.length === 0) {
      await this.createConfig();
      return;
    }
    const current = this.profile;
    const items = this.profiles.map((p) => ({
      label: p.name,
      description: `${p.username ? p.username + "@" : ""}${p.host}:${p.folders.map((f) => f.remotePath).join(", ")}`,
      detail: `模式 ${p.mode}${p.autoSync ? " · 保存自动同步" : ""}`,
      picked: p.name === current?.name,
    }));
    const extra = [
      { label: "$(edit) 编辑配置文件", description: CONFIG_REL },
      { label: current?.autoSync ? "$(circle-slash) 关闭保存自动同步" : "$(zap) 开启保存自动同步" },
    ];
    const pick = await vscode.window.showQuickPick([...items, ...extra], { placeHolder: "选择同步配置" });
    if (!pick) return;
    if (pick === extra[0]) return this.createConfig();
    if (pick === extra[1]) return this.toggleAutoSync();
    if (pick.label !== current?.name) {
      await this.context.workspaceState.update(SELECTED_KEY, pick.label);
      await this.disconnect(true);
      this.updateStatus();
      this.pushProfileToPanel(false);
    }
  }

  /** Flip autoSync for the selected profile and write it back to syncui.json. */
  private async toggleAutoSync() {
    const p = this.requireProfile();
    const file = this.configPath();
    if (!p || !file) return;
    const doc = await vscode.workspace.openTextDocument(file);
    const text = doc.getText();
    const next = !p.autoSync;
    const edited = setAutoSyncInText(text, p.name, next, this.profiles.length);
    if (edited === null) {
      vscode.window.showErrorMessage("SyncUI：无法定位配置项，请手动修改 autoSync");
      await vscode.window.showTextDocument(doc);
      return;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(text.length)), edited);
    await vscode.workspace.applyEdit(edit);
    await doc.save();
    this.reload(false);
    vscode.window.setStatusBarMessage(`SyncUI：保存自动同步已${next ? "开启" : "关闭"}`, 3000);
  }

  // ---------- connection ----------

  private setConnected(info: ConnectionInfo | null) {
    this.connected = info;
    if (!info && this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.updateStatus();
    this.postToPanel({ type: "event", event: "host-connection", payload: { connected: !!info?.agentReady } });
  }

  private touch() {
    const p = this.profile;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!p || !p.idleTimeout || !this.connected) return;
    this.idleTimer = setTimeout(() => {
      if (this.busy > 0) return this.touch();
      this.output.appendLine(`空闲 ${Math.round(p.idleTimeout / 1000)}s，断开 SSH`);
      void this.disconnect(true);
    }, p.idleTimeout);
  }

  private async ensureConnected(p: Profile): Promise<ConnectionInfo> {
    if (this.connected?.agentReady) {
      const alive = await this.daemon.call<ConnectionInfo | null>("ssh_status", { id: p.id }).catch(() => null);
      if (alive?.agentReady) {
        this.touch();
        return alive;
      }
      this.setConnected(null);
    }
    if (!this.connecting) {
      this.connecting = this.connect(p).finally(() => (this.connecting = null));
    }
    return this.connecting;
  }

  private async connect(p: Profile): Promise<ConnectionInfo> {
    this.passwordUsed = false;
    this.passphraseUsed = false;
    const info = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `SyncUI：连接 ${p.host}` },
      () =>
        this.daemon.call<ConnectionInfo>("connect_ssh", {
          profile: toSshProfile(p),
          password: p.password || null,
        })
    );
    if (info.message.trim()) this.output.appendLine(info.message.trim());
    if (!info.rsyncReady) throw new Error(`远端缺少 rsync >= 3.2.0。${info.message}`);
    if (!info.agentReady) {
      const pick = await vscode.window.showWarningMessage(
        `SyncUI：${p.host} 尚未部署远端工具（${info.arch}），需要部署后才能对比与同步。`,
        "部署"
      );
      if (pick !== "部署") throw new Error("远端工具未部署");
      const ready = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "SyncUI：正在部署远端工具…" },
        () => this.daemon.call<ConnectionInfo>("deploy_ssh_agent", { id: p.id })
      );
      this.setConnected(ready);
      this.touch();
      return ready;
    }
    this.output.appendLine(`已连接 ${info.user}@${p.host}（${info.arch}）`);
    this.setConnected(info);
    this.touch();
    return info;
  }

  private async deployAgent() {
    const p = this.requireProfile();
    if (!p) return;
    try {
      if (!this.connected) {
        this.passwordUsed = false;
        const info = await this.daemon.call<ConnectionInfo>("connect_ssh", {
          profile: toSshProfile(p),
          password: p.password || null,
        });
        this.setConnected(info.agentReady ? info : null);
      }
      const ready = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "SyncUI：正在部署远端工具…" },
        () => this.daemon.call<ConnectionInfo>("deploy_ssh_agent", { id: p.id })
      );
      this.setConnected(ready);
      vscode.window.showInformationMessage(`SyncUI：远端工具已就绪（${ready.arch}）`);
    } catch (e) {
      this.reportError("部署失败", e);
    }
  }

  private async disconnect(silent = false) {
    const p = this.profile;
    const id = this.connected?.id ?? p?.id;
    if (id) await this.daemon.call("disconnect_ssh", { id }).catch(() => undefined);
    this.setConnected(null);
    if (!silent) vscode.window.setStatusBarMessage("SyncUI：已断开", 2000);
  }

  private onDaemonEvent(event: string, payload: any) {
    if (event === "ssh-auth-request") {
      void this.answerAuth(payload);
      return;
    }
    if (event === "diagnostic-log") {
      this.output.appendLine(String(payload));
    } else if (event === "ssh-connection-state" && payload?.connected === false) {
      this.output.appendLine(`SSH 断开：${payload.reason}`);
      this.setConnected(null);
    }
    this.postToPanel({ type: "event", event, payload });
  }

  /** Reply to OpenSSH askpass prompts: config secrets first, then ask the user. */
  private async answerAuth(req: { id: string; prompt: string; kind: string }) {
    const p = this.profile;
    const lower = req.prompt.toLowerCase();
    let answer: string | null | undefined;
    if (req.kind === "hostKey") {
      const pick = await vscode.window.showWarningMessage(
        "SyncUI：首次连接此服务器，请核对主机指纹",
        { modal: true, detail: req.prompt },
        "信任并继续"
      );
      answer = pick ? "yes" : null;
    } else if (lower.includes("passphrase") && p?.passphrase && !this.passphraseUsed) {
      this.passphraseUsed = true;
      answer = p.passphrase;
    } else if (lower.includes("password") && p?.password && !this.passwordUsed) {
      this.passwordUsed = true;
      answer = p.password;
    } else {
      const retry = (lower.includes("password") && this.passwordUsed) || (lower.includes("passphrase") && this.passphraseUsed);
      answer = await vscode.window.showInputBox({
        title: "SyncUI SSH 身份验证",
        prompt: (retry ? "配置中的密码/口令无效。" : "") + req.prompt,
        password: true,
        ignoreFocusOut: true,
      });
      if (answer === undefined) answer = null;
    }
    await this.daemon.call("ssh_auth_reply", { id: req.id, answer }).catch(() => undefined);
  }

  // ---------- sync operations ----------

  private remoteEndpoint(p: Profile, f: Folder) {
    return { kind: "ssh", profileId: p.id, path: f.remotePath };
  }

  private target(p: Profile, f: Folder) {
    return { local: f.localPath, remote: f.remotePath, remoteEndpoint: this.remoteEndpoint(p, f) };
  }

  private displayLocal(f: Folder): string {
    if (!this.workspaceRoot) return f.localPath;
    const rel = path.relative(this.workspaceRoot, f.localPath);
    return !rel ? "." : rel.startsWith("..") ? f.localPath : rel;
  }

  private compareOptions(p: Profile) {
    return { useHash: p.useHash, ignore: p.ignore, mode: p.mode };
  }

  private async run<T>(fn: () => Thenable<T>): Promise<T> {
    this.busy++;
    this.updateStatus();
    try {
      return await fn();
    } finally {
      this.busy--;
      this.touch();
      this.updateStatus();
    }
  }

  private reportError(prefix: string, e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    this.output.appendLine(`${prefix}：${msg}`);
    void vscode.window.showErrorMessage(`SyncUI ${prefix}：${msg}`, "查看日志").then((pick) => {
      if (pick) this.output.show();
    });
  }

  /** Compare, then apply uploads/downloads without opening the panel. */
  private async quickSync() {
    const p = this.requireProfile();
    if (!p) return;
    await vscode.workspace.saveAll(false);
    await this.uploading;
    try {
      await this.run(() =>
        vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `SyncUI 快速同步 · ${p.name}`, cancellable: true },
          async (progress, token) => {
            token.onCancellationRequested(() => {
              void this.daemon.call("cancel_compare").catch(() => undefined);
              void this.daemon.call("cancel_sync").catch(() => undefined);
            });
            await this.ensureConnected(p);
            const total: QuickTotals = { uploaded: 0, downloaded: 0, failed: 0, skipped: 0, bytes: 0, planned: 0, errors: [], deletions: [], conflicts: [], cancelled: false };
            const many = p.folders.length > 1;
            for (const [i, f] of p.folders.entries()) {
              if (token.isCancellationRequested) break;
              const where = many ? `[${i + 1}/${p.folders.length}] ${this.displayLocal(f)}：` : "";
              progress.report({ message: `${where}对比中…` });
              // The daemon keeps one comparison at a time, so folders run sequentially.
              const result = await this.daemon.call<CompareResult>("compare_dirs", {
                ...this.target(p, f),
                options: this.compareOptions(p),
              });
              if (token.isCancellationRequested) break;
              const transfer: string[] = [];
              for (const e of result.entries) {
                if (e.action === "upload" || e.action === "download") transfer.push(e.relPath);
                else if (e.action === "deleteLocal" || e.action === "deleteRemote") total.deletions.push({ folder: f, entry: e });
                else if (e.action === "conflict") {
                  const op = resolveConflict(e, p.conflictPolicy);
                  if (op === "upload" || op === "download") transfer.push(e.relPath);
                  else if (op) total.deletions.push({ folder: f, entry: e });
                  else total.conflicts.push({ folder: f, entry: e });
                }
              }
              total.planned += transfer.length;
              if (transfer.length > 0 && result.comparisonId) {
                progress.report({ message: `${where}传输 ${transfer.length} 个文件…` });
                const res = await this.daemon.call<SyncResult>("sync_entries", {
                  comparisonId: result.comparisonId,
                  selectedPaths: transfer,
                  conflictPolicy: p.conflictPolicy,
                  concurrency: p.concurrency,
                });
                total.uploaded += res.uploaded;
                total.downloaded += res.downloaded;
                total.failed += res.failed;
                total.skipped += res.skipped;
                total.bytes += res.bytesCopied;
                total.cancelled ||= res.cancelled;
                total.errors.push(...res.errors.map((e) => where + e));
                if (res.cancelled) break;
              }
            }
            this.reportQuickSync(p, total);
          }
        )
      );
    } catch (e) {
      if (String(e).includes("已取消")) vscode.window.setStatusBarMessage("SyncUI：已取消", 3000);
      else this.reportError("快速同步失败", e);
    }
  }

  private reportQuickSync(p: Profile, t: QuickTotals) {
    const parts: string[] = [];
    if (t.planned > 0) {
      parts.push(`↑${t.uploaded} ↓${t.downloaded}`);
      if (t.bytes) parts.push(formatBytes(t.bytes));
      if (t.failed || t.skipped) parts.push(`失败 ${t.failed} 跳过 ${t.skipped}`);
    } else parts.push("没有需要上传/下载的文件");
    for (const e of t.errors) this.output.appendLine(`同步错误：${e}`);
    const review = [...t.deletions, ...t.conflicts];
    const failed = t.failed > 0 || t.cancelled || t.errors.length > 0;
    if (review.length > 0) {
      const what = [
        t.deletions.length ? `${t.deletions.length} 个删除项` : "",
        t.conflicts.length ? `${t.conflicts.length} 个冲突` : "",
      ].filter(Boolean).join("、");
      const first = p.folders.indexOf(review[0].folder);
      const where = p.folders.length > 1 ? `（位于 ${[...new Set(review.map((r) => this.displayLocal(r.folder)))].join("、")}）` : "";
      void vscode.window
        .showWarningMessage(`SyncUI ${p.name}：${parts.join("，")}。另有 ${what}${where}需要在对比窗口中确认。`, "打开对比窗口")
        .then((pick) => {
          if (pick) this.openPanel(true, first);
        });
    } else if (failed) {
      void vscode.window
        .showWarningMessage(`SyncUI ${p.name}：${parts.join("，")}。${t.errors[0] ?? ""}`, "查看日志")
        .then((pick) => pick && this.output.show());
    } else {
      vscode.window.setStatusBarMessage(`$(check) SyncUI ${p.name}：${parts.join("，")}`, 5000);
    }
    if (this.panel) this.postToPanel({ type: "event", event: "host-compare", payload: null });
  }

  private onSave(doc: vscode.TextDocument) {
    const p = this.profile;
    if (!p || !p.autoSync || doc.uri.scheme !== "file") return;
    const hit = locate(p, doc.uri.fsPath);
    if (!hit || isIgnored(hit.rel, p.ignore)) return;
    if (p.mode === "mirror_pull") return;
    const queued = this.saveQueue.get(hit.folder) ?? new Set<string>();
    queued.add(hit.rel);
    this.saveQueue.set(hit.folder, queued);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const batches = [...this.saveQueue].map(([f, paths]) => [f, [...paths]] as [Folder, string[]]);
      this.saveQueue.clear();
      for (const [f, paths] of batches) this.uploading = this.uploading.then(() => this.uploadPaths(p, f, paths, true));
    }, 300);
  }

  private async uploadCommand(uri?: vscode.Uri, all?: vscode.Uri[]) {
    const p = this.requireProfile();
    if (!p) return;
    const targets = all?.length ? all : uri ? [uri] : vscode.window.activeTextEditor ? [vscode.window.activeTextEditor.document.uri] : [];
    const batches = new Map<Folder, Set<string>>();
    const add = (f: Folder, rel: string) => {
      if (isIgnored(rel, p.ignore)) return;
      const set = batches.get(f) ?? new Set<string>();
      set.add(rel);
      batches.set(f, set);
    };
    for (const t of targets) {
      if (t.scheme !== "file") continue;
      const stat = fs.statSync(t.fsPath, { throwIfNoEntry: false });
      if (stat?.isDirectory()) {
        // A selected directory may contain several sync folders, or sit inside one.
        for (const f of p.folders) {
          const inside = locate({ ...p, folders: [f] }, t.fsPath);
          const rel = path.relative(t.fsPath, f.localPath);
          const containsFolder = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
          if (inside || containsFolder) for (const r of listFiles(p, f, inside ? t.fsPath : f.localPath)) add(f, r);
        }
      } else {
        const hit = locate(p, t.fsPath);
        if (hit) add(hit.folder, hit.rel);
      }
    }
    if (batches.size === 0) {
      vscode.window.showWarningMessage("SyncUI：所选文件不在同步目录内或已被忽略");
      return;
    }
    await vscode.workspace.saveAll(false);
    for (const [f, paths] of batches) this.uploading = this.uploading.then(() => this.uploadPaths(p, f, [...paths], false));
    await this.uploading;
  }

  private async uploadPaths(p: Profile, f: Folder, paths: string[], fromSave: boolean) {
    try {
      const res = await this.run(async () => {
        await this.ensureConnected(p);
        return this.daemon.call<UploadResult>("upload_paths", {
          ...this.target(p, f),
          paths,
          options: this.compareOptions(p),
          checkRemote: p.compareBeforeSync,
        });
      });
      for (const e of res.errors) this.output.appendLine(`上传错误：${e}`);
      if (res.uploaded.length) {
        const label = res.uploaded.length === 1 ? res.uploaded[0] : `${res.uploaded.length} 个文件`;
        vscode.window.setStatusBarMessage(`$(cloud-upload) 已上传 ${label}`, 3000);
        this.output.appendLine(`已上传：${res.uploaded.join(", ")}`);
      } else if (!fromSave && res.unchanged.length && !res.conflicts.length && !res.errors.length) {
        vscode.window.setStatusBarMessage("SyncUI：远端已是最新", 3000);
      }
      if (res.conflicts.length) {
        const names = res.conflicts.map((c) => c.relPath);
        const pick = await vscode.window.showWarningMessage(
          `SyncUI：远端文件已被修改，未覆盖：${names.slice(0, 3).join(", ")}${names.length > 3 ? " 等" : ""}`,
          "查看差异",
          "强制上传",
          "打开对比窗口"
        );
        if (pick === "查看差异") await this.openNativeDiff(p, f, names[0]);
        else if (pick === "强制上传") {
          const forced = await this.run(() =>
            this.daemon.call<UploadResult>("upload_paths", {
              ...this.target(p, f),
              paths: names,
              options: this.compareOptions(p),
              checkRemote: false,
            })
          );
          vscode.window.setStatusBarMessage(`$(cloud-upload) 已强制上传 ${forced.uploaded.length} 个文件`, 3000);
        } else if (pick === "打开对比窗口") this.openPanel(true, p.folders.indexOf(f));
      }
      if (res.errors.length) {
        void vscode.window.showWarningMessage(`SyncUI 上传未完成：${res.errors[0]}`, "查看日志").then((x) => x && this.output.show());
      }
    } catch (e) {
      this.reportError(fromSave ? "保存自动上传失败" : "上传失败", e);
    }
  }

  /** Open VS Code's diff editor: remote snapshot (read-only) vs local file. */
  private async openNativeDiff(p: Profile, f: Folder, relPath: string) {
    try {
      const pair = await this.daemon.call<any>("read_file_pair", {
        ...this.target(p, f),
        relPath,
      });
      const side = pair.remote;
      if (side.binary || side.tooLarge || side.error) {
        vscode.window.showWarningMessage(`SyncUI：远端文件无法以文本对比（${side.error ?? (side.binary ? "二进制" : "过大")}）`);
        return;
      }
      const uri = vscode.Uri.from({ scheme: "syncui-remote", path: f.remotePath + "/" + relPath, query: String(Date.now()) });
      this.remoteDocs.set(uri.toString(), side.exists ? side.content ?? "" : "");
      this.remoteDocEmitter.fire(uri);
      const local = vscode.Uri.file(path.join(f.localPath, relPath));
      await vscode.commands.executeCommand("vscode.diff", uri, local, `${relPath} (远程 ↔ 本地)`);
    } catch (e) {
      this.reportError("读取差异失败", e);
    }
  }

  // ---------- webview panel ----------

  private openPanel(compareNow: boolean, folder?: number) {
    const p = this.requireProfile();
    if (!p) return;
    const switching = folder !== undefined && folder >= 0 && folder !== this.panelFolder;
    if (folder !== undefined && folder >= 0) this.panelFolder = folder;
    if (this.panel) {
      this.panel.reveal();
      if (switching) this.pushProfileToPanel(compareNow);
      else if (compareNow) this.postToPanel({ type: "event", event: "host-compare", payload: null });
      return;
    }
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    const panel = vscode.window.createWebviewPanel("syncui.panel", `SyncUI · ${p.name}`, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media],
    });
    this.panel = panel;
    this.panelReady = false;
    this.pendingPanelCompare = compareNow;
    panel.iconPath = new vscode.ThemeIcon("diff");
    panel.webview.html = this.panelHtml(panel.webview, media);
    panel.onDidDispose(() => {
      this.panel = null;
      this.panelReady = false;
    });
    panel.webview.onDidReceiveMessage((msg) => this.onPanelMessage(msg));
  }

  private panelHtml(webview: vscode.Webview, media: vscode.Uri): string {
    const script = webview.asWebviewUri(vscode.Uri.joinPath(media, "assets", "index.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(media, "assets", "index.css"));
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${style}" />
<title>SyncUI</title>
</head>
<body>
<div id="root"></div>
<script type="module" nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  private postToPanel(msg: unknown) {
    if (this.panel && this.panelReady) void this.panel.webview.postMessage(msg);
  }

  private pushProfileToPanel(compareNow: boolean) {
    const p = this.profile;
    if (!p || !this.panel) return;
    if (this.panelFolder >= p.folders.length) this.panelFolder = 0;
    const f = p.folders[this.panelFolder];
    if (this.panel.title !== `SyncUI · ${p.name}`) this.panel.title = `SyncUI · ${p.name}`;
    this.postToPanel({
      type: "event",
      event: "host-profile",
      payload: {
        name: p.name,
        localPath: f.localPath,
        remoteEndpoint: this.remoteEndpoint(p, f),
        label: `${p.username ? p.username + "@" : ""}${p.host}`,
        folders: p.folders.map((x) => `${this.displayLocal(x)} ⇄ ${x.remotePath}`),
        folderIndex: this.panelFolder,
        mode: p.mode,
        conflictPolicy: p.conflictPolicy,
        useHash: p.useHash,
        concurrency: p.concurrency,
        ignore: p.ignore,
        connected: !!this.connected?.agentReady,
        compareNow,
      },
    });
  }

  private async onPanelMessage(msg: any) {
    const p = this.profile;
    switch (msg?.type) {
      case "ready": {
        this.panelReady = true;
        let compareNow = this.pendingPanelCompare;
        this.pendingPanelCompare = false;
        if (p && !this.connected) {
          try {
            await this.ensureConnected(p);
          } catch (e) {
            compareNow = false;
            this.reportError("连接失败", e);
          }
        }
        this.pushProfileToPanel(compareNow);
        return;
      }
      case "invoke": {
        const respond = (body: { result?: unknown; error?: string }) =>
          this.postToPanel({ type: "response", id: msg.id, ...body });
        try {
          if (p && ["compare_dirs", "read_file_pair", "write_file_text", "compare_one_entry"].includes(msg.method)) {
            await this.ensureConnected(p);
          }
          const result = await this.run(() => this.daemon.call(msg.method, msg.params));
          respond({ result: result ?? null });
        } catch (e) {
          respond({ error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      case "connect":
        if (!p) return;
        try {
          await this.disconnect(true);
          await this.ensureConnected(p);
          this.pushProfileToPanel(false);
        } catch (e) {
          this.reportError("连接失败", e);
        }
        return;
      case "openConfig":
        return this.createConfig();
      case "openDiff":
        if (p && typeof msg.relPath === "string") return this.openNativeDiff(p, p.folders[this.panelFolder] ?? p.folders[0], msg.relPath);
        return;
      case "selectFolder":
        if (p && Number.isInteger(msg.index) && msg.index >= 0 && msg.index < p.folders.length) {
          this.panelFolder = msg.index;
          this.pushProfileToPanel(false);
        }
        return;
      case "synced":
        vscode.window.setStatusBarMessage(`$(check) SyncUI：${msg.summary}`, 5000);
        return;
    }
  }

  dispose() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.panel?.dispose();
    this.daemon.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

function resolveConflict(e: DiffEntry, policy: Profile["conflictPolicy"]): string | null {
  switch (policy) {
    case "local":
      return e.localSize == null ? "delRemote" : "upload";
    case "remote":
      return e.remoteSize == null ? "delLocal" : "download";
    case "newer":
      return e.newer === "local" ? "upload" : "download";
    default:
      return null;
  }
}

interface QuickTotals {
  uploaded: number;
  downloaded: number;
  failed: number;
  skipped: number;
  bytes: number;
  planned: number;
  errors: string[];
  deletions: { folder: Folder; entry: DiffEntry }[];
  conflicts: { folder: Folder; entry: DiffEntry }[];
  cancelled: boolean;
}

/** Files under `dir`, relative to the sync folder `f`. */
function listFiles(p: Profile, f: Folder, dir: string): string[] {
  const out: string[] = [];
  const single = { ...p, folders: [f] };
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      const rel = locate(single, full)?.rel;
      if (!rel || isIgnored(rel, p.ignore)) continue;
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(rel);
    }
  };
  walk(dir);
  return out;
}

let controller: SyncController | null = null;

export function activate(context: vscode.ExtensionContext) {
  controller = new SyncController(context);
  context.subscriptions.push(controller);
}

export function deactivate() {
  controller?.dispose();
  controller = null;
}
