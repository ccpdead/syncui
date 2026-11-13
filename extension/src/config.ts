// Parsing of .vscode/syncui.json. Kept free of the `vscode` module so it can be unit tested.
import * as path from "path";
import { createHash } from "crypto";

export type SyncMode = "mirror" | "mirror_pull" | "twoway";
export type ConflictPolicy = "newer" | "local" | "remote" | "skip";

/** Raw entry as written by the user. */
export interface RawProfile {
  name?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  localPath?: string | string[];
  remotePath?: string | string[];
  mode?: SyncMode;
  conflictPolicy?: ConflictPolicy;
  useHash?: boolean;
  autoSync?: boolean;
  uploadOnSave?: boolean;
  compareBeforeSync?: boolean;
  idleTimeout?: number;
  ignore?: string[];
  concurrency?: number;
}

export interface Profile {
  name: string;
  host: string;
  port?: number;
  username: string;
  password: string;
  privateKeyPath: string;
  passphrase: string;
  /** Local/remote directory pairs, matched by index in the config. */
  folders: Folder[];
  mode: SyncMode;
  conflictPolicy: ConflictPolicy;
  useHash: boolean;
  autoSync: boolean;
  compareBeforeSync: boolean;
  idleTimeout: number;
  /** Rules in the engine's format (see normalizeIgnore). */
  ignore: string[];
  concurrency: number;
  /** Stable connection id for the daemon. */
  id: string;
}

export interface Folder {
  /** Absolute local root. */
  localPath: string;
  remotePath: string;
}

const MODES: SyncMode[] = ["mirror", "mirror_pull", "twoway"];
const POLICIES: ConflictPolicy[] = ["newer", "local", "remote", "skip"];

/** Strip // and /* *\/ comments and trailing commas so users can annotate the file. */
export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inString) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i++;
      } else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/**
 * Convert glob-style rules to the engine's format. The engine matches a bare
 * name at any depth and prunes whole directories, so `** /.git/**` becomes
 * `**\/.git`, and a trailing `/**` or `/` is dropped.
 */
export function normalizeIgnore(rules: string[]): string[] {
  const out: string[] = [];
  for (const raw of rules) {
    let r = raw.trim().replace(/\\/g, "/");
    if (!r || r.startsWith("#")) continue;
    if (r.startsWith("./")) r = r.slice(2);
    while (r.endsWith("/**") || r.endsWith("/")) r = r.endsWith("/**") ? r.slice(0, -3) : r.slice(0, -1);
    if (r.startsWith("/")) r = r.slice(1);
    if (!r || r === "**") continue;
    if (!out.includes(r)) out.push(r);
  }
  return out;
}

/** Same semantics as sync_core::engine::is_ignored, for filtering saved files. */
export function isIgnored(rel: string, ignore: string[]): boolean {
  return ignore.some((raw) => {
    const anyDepth = raw.startsWith("**/");
    const pat = raw.replace(/^(\*\*\/)+/, "").replace(/^\/+|\/+$/g, "");
    if (!pat) return false;
    const relParts = rel.split("/");
    if (pat.includes("/")) {
      const patParts = pat.split("/");
      const at = (start: number) =>
        start + patParts.length <= relParts.length &&
        patParts.every((p, i) => globMatch(p, relParts[start + i]));
      return anyDepth ? relParts.some((_, i) => at(i)) : at(0);
    }
    return relParts.some((part) => globMatch(pat, part));
  });
}

function globMatch(pat: string, name: string): boolean {
  if (!/[*?]/.test(pat)) return pat === name;
  const re = new RegExp(
    "^" + pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
    "s"
  );
  return re.test(name);
}

export class ConfigError extends Error {}

export function parseConfig(text: string, workspaceRoot: string): Profile[] {
  let data: unknown;
  try {
    data = JSON.parse(stripJsonc(text));
  } catch (e) {
    throw new ConfigError(`syncui.json 不是有效的 JSON：${(e as Error).message}`);
  }
  const list = Array.isArray(data) ? data : [data];
  if (list.length === 0) throw new ConfigError("syncui.json 中没有配置");
  const names = new Set<string>();
  return list.map((raw, i) => {
    if (!raw || typeof raw !== "object") throw new ConfigError(`第 ${i + 1} 项配置不是对象`);
    const p = normalizeProfile(raw as RawProfile, workspaceRoot, i);
    if (names.has(p.name)) throw new ConfigError(`配置名称重复：${p.name}`);
    names.add(p.name);
    return p;
  });
}

function normalizeProfile(r: RawProfile, root: string, index: number): Profile {
  const name = (r.name ?? "").trim() || (index === 0 ? "default" : `profile-${index + 1}`);
  const where = `配置 "${name}"`;
  const host = (r.host ?? "").trim();
  if (!host) throw new ConfigError(`${where} 缺少 host`);
  if (r.port !== undefined && (!Number.isInteger(r.port) || r.port < 1 || r.port > 65535))
    throw new ConfigError(`${where} 的 port 无效`);
  if (r.mode !== undefined && !MODES.includes(r.mode))
    throw new ConfigError(`${where} 的 mode 只能是 ${MODES.join(" / ")}`);
  if (r.conflictPolicy !== undefined && !POLICIES.includes(r.conflictPolicy))
    throw new ConfigError(`${where} 的 conflictPolicy 只能是 ${POLICIES.join(" / ")}`);
  if (r.ignore !== undefined && (!Array.isArray(r.ignore) || r.ignore.some((x) => typeof x !== "string")))
    throw new ConfigError(`${where} 的 ignore 必须是字符串数组`);
  const folders = parseFolders(r, root, where);
  const username = (r.username ?? "").trim();
  const port = r.port;
  const id =
    "vscode-" +
    createHash("sha256").update(`${name}\0${host}\0${port ?? ""}\0${username}`).digest("hex").slice(0, 16);
  return {
    name,
    host,
    port,
    username,
    password: r.password ?? "",
    privateKeyPath: expandHome((r.privateKeyPath ?? "").trim()),
    passphrase: r.passphrase ?? "",
    folders,
    mode: r.mode ?? "mirror",
    conflictPolicy: r.conflictPolicy ?? "newer",
    useHash: r.useHash ?? false,
    autoSync: r.autoSync ?? r.uploadOnSave ?? false,
    compareBeforeSync: r.compareBeforeSync ?? true,
    idleTimeout: Math.max(0, r.idleTimeout ?? 30 * 60 * 1000),
    ignore: normalizeIgnore(r.ignore ?? ["**/.git/**", "**/.vscode/**"]),
    concurrency: Math.max(1, Math.min(32, r.concurrency ?? 4)),
    id,
  };
}

function asList(v: unknown, field: string, where: string): string[] | undefined {
  if (v === undefined) return undefined;
  const list = Array.isArray(v) ? v : [v];
  if (list.length === 0 || list.some((x) => typeof x !== "string"))
    throw new ConfigError(`${where} 的 ${field} 必须是字符串或非空字符串数组`);
  return (list as string[]).map((x) => x.trim());
}

/** Pair localPath[i] with remotePath[i]; a missing localPath means the workspace root. */
function parseFolders(r: RawProfile, root: string, where: string): Folder[] {
  const remotes = asList(r.remotePath, "remotePath", where);
  if (!remotes) throw new ConfigError(`${where} 缺少 remotePath`);
  const locals = asList(r.localPath, "localPath", where) ?? (remotes.length === 1 ? [""] : undefined);
  if (!locals || locals.length !== remotes.length)
    throw new ConfigError(
      `${where} 的 localPath 与 remotePath 数量必须一致（当前 ${locals?.length ?? 0} 个本地、${remotes.length} 个远程）`
    );
  const folders = remotes.map((remote, i) => {
    if (!remote.startsWith("/")) throw new ConfigError(`${where} 的 remotePath "${remote}" 必须是绝对路径`);
    return {
      localPath: path.resolve(root, expandHome(locals[i]) || "."),
      remotePath: remote.length > 1 ? remote.replace(/\/+$/, "") : remote,
    };
  });
  // Nested pairs would sync the same files twice with different baselines.
  const nested = (a: string, b: string, sep: string) => a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
  for (let i = 0; i < folders.length; i++)
    for (let j = 0; j < folders.length; j++) {
      if (i === j) continue;
      if (nested(folders[i].localPath, folders[j].localPath, path.sep))
        throw new ConfigError(`${where} 的本地目录重复或嵌套：${folders[i].localPath} 与 ${folders[j].localPath}`);
      if (nested(folders[i].remotePath, folders[j].remotePath, "/"))
        throw new ConfigError(`${where} 的远程目录重复或嵌套：${folders[i].remotePath} 与 ${folders[j].remotePath}`);
    }
  return folders;
}

function expandHome(p: string): string {
  if (p === "~" || p.startsWith("~/")) return path.join(process.env.HOME ?? "", p.slice(1));
  return p;
}

/** SshProfile shape understood by the Rust daemon. */
export function toSshProfile(p: Profile) {
  return {
    id: p.id,
    name: p.name,
    host: p.host,
    user: p.username,
    port: p.port ?? null,
    identityFile: p.privateKeyPath,
    auth: p.password ? "password" : p.privateKeyPath ? "key" : "auto",
    rememberPassword: false,
  };
}

/** The sync folder containing `file` and the path relative to it, or null when outside all folders. */
export function locate(p: Profile, file: string): { folder: Folder; rel: string } | null {
  for (const folder of p.folders) {
    const rel = path.relative(folder.localPath, file);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    return { folder, rel: rel.split(path.sep).join("/") };
  }
  return null;
}

/**
 * Set `"autoSync": value` inside the profile named `name`, preserving comments
 * and formatting. Returns null when the object can't be located.
 */
export function setAutoSyncInText(text: string, name: string, value: boolean, count: number): string | null {
  const bounds = findProfileObject(text, name, count);
  if (!bounds) return null;
  const [start, end] = bounds;
  const body = text.slice(start, end);
  const re = /("autoSync"\s*:\s*)(true|false)/;
  if (re.test(body)) return text.slice(0, start) + body.replace(re, `$1${value}`) + text.slice(end);
  const alias = /("uploadOnSave"\s*:\s*)(true|false)/;
  if (alias.test(body)) return text.slice(0, start) + body.replace(alias, `$1${value}`) + text.slice(end);
  const indent = /\n([ \t]+)"/.exec(body)?.[1] ?? "  ";
  const insert = `{\n${indent}"autoSync": ${value},`;
  return text.slice(0, start) + insert + body.slice(1) + text.slice(end);
}

function findProfileObject(text: string, name: string, count: number): [number, number] | null {
  // Walk top-level objects (depth 1 in an array, or the root object).
  const objects: [number, number][] = [];
  let depth = 0;
  let inString = false;
  let objStart = -1;
  const rootIsArray = text.trimStart().startsWith("[") || text.replace(/\/\/.*$/gm, "").trimStart().startsWith("[");
  const target = rootIsArray ? 1 : 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) return null;
      i++;
    } else if (c === "{" || c === "[") {
      if (c === "{" && depth === target) objStart = i;
      depth++;
    } else if (c === "}" || c === "]") {
      depth--;
      if (c === "}" && depth === target && objStart >= 0) {
        objects.push([objStart, i + 1]);
        objStart = -1;
      }
    }
  }
  if (objects.length === 1 && count === 1) return objects[0];
  const byName = objects.find(([s, e]) => new RegExp(`"name"\\s*:\\s*${JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(text.slice(s, e)));
  return byName ?? null;
}

export const TEMPLATE = `[
  {
    "name": "default",
    "host": "192.168.1.10",
    "port": 22,
    "username": "ubuntu",
    // 留空则使用密钥 / ssh-agent，或在连接时弹窗输入
    "password": "",
    "privateKeyPath": "",
    "passphrase": "",
    // 本地目录，默认为工作区根目录（可写相对路径）
    // 多个目录写成数组，与 remotePath 按顺序一一对应，例如：
    // "localPath": ["src", "config"],
    // "remotePath": ["/home/ubuntu/ros2_ws/src", "/home/ubuntu/ros2_ws/config"],
    "localPath": "",
    "remotePath": "/home/ubuntu/ros2_ws",
    // mirror: 本地→远程，mirror_pull: 远程→本地，twoway: 双向三方对比
    "mode": "mirror",
    "conflictPolicy": "newer",
    // 保存文件时自动上传
    "autoSync": true,
    // 自动上传前检查远端是否被别处修改，若是则提示冲突而不覆盖
    "compareBeforeSync": true,
    "useHash": false,
    // 空闲多久(ms)后断开 SSH，0 表示不自动断开
    "idleTimeout": 1800000,
    "ignore": ["**/.git/**", "**/.vscode/**", "build", "install", "log"],
    "concurrency": 4
  }
]
`;
