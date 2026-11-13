// Transport between the React UI and its backend: Tauri IPC on the desktop,
// postMessage to the extension host inside a VS Code webview.
import { invoke as tauriInvoke, isTauri } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";

interface VsCodeApi {
  postMessage(message: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

type HostMessage =
  | { type: "response"; id: number; result?: unknown; error?: string }
  | { type: "event"; event: string; payload: unknown };

const vscode: VsCodeApi | null =
  typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;

export const inVsCode = vscode !== null;
/** True when a real backend is attached (desktop app or VS Code). */
export const hasBackend = () => inVsCode || isTauri();

let nextId = 1;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
const listeners = new Map<string, Set<(e: { payload: unknown }) => void>>();

if (vscode) {
  window.addEventListener("message", (ev: MessageEvent<HostMessage>) => {
    const msg = ev.data;
    if (msg?.type === "response") {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error !== undefined) p.reject(msg.error);
      else p.resolve(msg.result);
    } else if (msg?.type === "event") {
      listeners.get(msg.event)?.forEach((fn) => fn({ payload: msg.payload }));
    }
  });
}

export function invoke<T>(method: string, params?: Record<string, unknown>): Promise<T> {
  if (!vscode) return tauriInvoke<T>(method, params);
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    vscode.postMessage({ type: "invoke", id, method, params: params ?? {} });
  });
}

export function listen<T>(event: string, handler: (e: { payload: T }) => void): Promise<() => void> {
  if (!vscode) return tauriListen<T>(event, handler);
  const set = listeners.get(event) ?? new Set();
  const fn = handler as (e: { payload: unknown }) => void;
  set.add(fn);
  listeners.set(event, set);
  return Promise.resolve(() => set.delete(fn));
}

/** Fire-and-forget request to the VS Code extension (no-op on desktop). */
export function postToHost(type: string, data: Record<string, unknown> = {}) {
  vscode?.postMessage({ type, ...data });
}
