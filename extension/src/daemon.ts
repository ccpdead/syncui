import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import * as readline from "readline";
import { EventEmitter } from "events";

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/** Line-delimited JSON-RPC client for the syncui-daemon process. */
export class Daemon extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();

  constructor(
    private readonly binary: string,
    private readonly args: string[],
    private readonly log: (line: string) => void
  ) {
    super();
  }

  private start(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const child = spawn(this.binary, this.args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    readline.createInterface({ input: child.stdout }).on("line", (line) => this.onLine(line));
    readline.createInterface({ input: child.stderr }).on("line", (line) => this.log(line));
    const fail = (reason: string) => {
      if (this.child !== child) return;
      this.child = null;
      for (const p of this.pending.values()) p.reject(new Error(reason));
      this.pending.clear();
      this.emit("exit", reason);
    };
    child.on("error", (e) => fail(`无法启动 syncui-daemon：${e.message}`));
    child.on("exit", (code, signal) => fail(`syncui-daemon 已退出（${signal ?? code}）`));
    return child;
  }

  private onLine(line: string) {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log(`[daemon] ${line}`);
      return;
    }
    if (msg.event) {
      this.emit("event", msg.event, msg.payload);
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if ("error" in msg) p.reject(new Error(String(msg.error)));
    else p.resolve(msg.result);
  }

  call<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const child = this.start();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  dispose() {
    // Closing stdin lets the daemon drop SSH masters before it exits.
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    child.once("exit", () => clearTimeout(timer));
  }
}
