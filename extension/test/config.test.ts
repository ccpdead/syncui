import { test } from "node:test";
import * as assert from "node:assert/strict";
import { isIgnored, locate, normalizeIgnore, parseConfig, setAutoSyncInText, toSshProfile } from "../src/config";

const sample = `{
  "name": "default",
  "host": "192.168.70.48",
  "port": 22,
  "username": "ubuntu",
  "password": "123",
  "privateKeyPath": "",
  "passphrase": "",
  "remotePath": "/home/ubuntu/ros2_ws",
  "uploadOnSave": true,
  "compareBeforeSync": true,
  "idleTimeout": 30000,
  "ignore": ["**/.git/**", "**/.vscode/**"],
  "concurrency": 4
}`;

test("single object from the user's example", () => {
  const [p] = parseConfig(sample, "/ws");
  assert.deepEqual(p.folders, [{ localPath: "/ws", remotePath: "/home/ubuntu/ros2_ws" }]);
  assert.equal(p.mode, "mirror");
  assert.equal(p.autoSync, true, "uploadOnSave is an alias");
  assert.deepEqual(p.ignore, ["**/.git", "**/.vscode"]);
  assert.equal(toSshProfile(p).auth, "password");
  assert.equal(toSshProfile(p).user, "ubuntu");
});

test("array with comments, relative localPath and autoSync precedence", () => {
  const ps = parseConfig(
    `[ // robots
      {"name":"a","host":"h","remotePath":"/r/","localPath":"src","autoSync":false,"uploadOnSave":true},
      {"name":"b","host":"h2","remotePath":"/x","mode":"twoway","privateKeyPath":"~/.ssh/id"},
    ]`,
    "/ws"
  );
  assert.deepEqual(ps[0].folders, [{ localPath: "/ws/src", remotePath: "/r" }]);
  assert.equal(ps[0].autoSync, false);
  assert.equal(toSshProfile(ps[1]).auth, "key");
  assert.notEqual(ps[0].id, ps[1].id);
});

test("invalid config is rejected", () => {
  assert.throws(() => parseConfig(`{"host":"h","remotePath":"rel"}`, "/ws"), /绝对路径/);
  assert.throws(() => parseConfig(`{"remotePath":"/r"}`, "/ws"), /host/);
  assert.throws(() => parseConfig(`{"host":"h","remotePath":"/r","mode":"x"}`, "/ws"), /mode/);
  assert.throws(() => parseConfig(`[{"host":"h","remotePath":"/r"},{"name":"default","host":"h","remotePath":"/r"}]`, "/ws"), /重复/);
});

test("ignore normalization and matching mirror the engine", () => {
  const rules = normalizeIgnore(["**/.git/**", "build/", "/install", "*.pyc", "src/gen/**", " ", "**"]);
  assert.deepEqual(rules, ["**/.git", "build", "install", "*.pyc", "src/gen"]);
  assert.ok(isIgnored(".git/config", rules));
  assert.ok(isIgnored("pkg/.git/HEAD", rules));
  assert.ok(isIgnored("a/build/x.o", rules));
  assert.ok(!isIgnored("rebuild.sh", rules));
  assert.ok(isIgnored("m/x.pyc", rules));
  assert.ok(isIgnored("src/gen/a.h", rules));
  assert.ok(!isIgnored("pkg/src/gen/a.h", rules), "rules with / are anchored at the root");
});

test("locate stays inside the local root", () => {
  const [p] = parseConfig(sample, "/ws");
  assert.equal(locate(p, "/ws/a/b.py")?.rel, "a/b.py");
  assert.equal(locate(p, "/other/x"), null);
  assert.equal(locate(p, "/ws"), null);
});

test("multiple folders pair localPath and remotePath by index", () => {
  const [p] = parseConfig(
    `{"host":"h","localPath":["src","config"],"remotePath":["/home/u/ws/src/","/home/u/ws/config"]}`,
    "/ws"
  );
  assert.deepEqual(p.folders, [
    { localPath: "/ws/src", remotePath: "/home/u/ws/src" },
    { localPath: "/ws/config", remotePath: "/home/u/ws/config" },
  ]);
  const hit = locate(p, "/ws/config/robot.yaml")!;
  assert.equal(hit.folder, p.folders[1]);
  assert.equal(hit.rel, "robot.yaml");
  assert.equal(locate(p, "/ws/README.md"), null, "files outside every folder are not synced");
  assert.equal(locate(p, "/ws/srcx/a"), null);
});

test("multiple folders are validated", () => {
  const cfg = (l: string, r: string) => parseConfig(`{"host":"h","localPath":${l},"remotePath":${r}}`, "/ws");
  assert.throws(() => cfg(`["a","b"]`, `["/x"]`), /数量必须一致/);
  assert.throws(() => parseConfig(`{"host":"h","remotePath":["/x","/y"]}`, "/ws"), /数量必须一致/);
  assert.throws(() => cfg(`["a","a/b"]`, `["/x","/y"]`), /本地目录重复或嵌套/);
  assert.throws(() => cfg(`["a","b"]`, `["/x","/x/y"]`), /远程目录重复或嵌套/);
  assert.throws(() => cfg(`["a","b"]`, `["/x","rel"]`), /绝对路径/);
  assert.throws(() => cfg(`[]`, `[]`), /非空/);
  assert.doesNotThrow(() => cfg(`["a","ab"]`, `["/x","/xy"]`), "prefix names are not nesting");
});

test("autoSync toggle edits only the selected profile", () => {
  const text = `[
  // keep me
  { "name": "a", "host": "h", "remotePath": "/r", "autoSync": true },
  {
    "name": "b",
    "host": "h",
    "remotePath": "/r"
  }
]`;
  const off = setAutoSyncInText(text, "a", false, 2)!;
  assert.match(off, /"name": "a", "host": "h", "remotePath": "\/r", "autoSync": false/);
  assert.match(off, /keep me/);
  const on = setAutoSyncInText(text, "b", true, 2)!;
  assert.equal(parseConfig(on, "/ws")[1].autoSync, true);
  assert.equal(parseConfig(on, "/ws")[0].autoSync, true);
  const single = setAutoSyncInText(sample, "default", false, 1)!;
  assert.equal(parseConfig(single, "/ws")[0].autoSync, false, "uploadOnSave alias is updated in place");
  assert.equal(setAutoSyncInText(text, "missing", true, 2), null);
});
