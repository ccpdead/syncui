# SyncUI 远程同步（VS Code 插件）

通过 SSH 把工作区与远程目录对比、同步。复用 SyncUI 桌面版的 Rust 引擎：远端 Agent 本地扫描，rsync 经 SSH 批量传输。

## 配置

在工作区创建 `.vscode/syncui.json`（命令面板：`SyncUI: 创建配置文件`）。可以写单个对象，也可以写数组（多个配置按 `name` 选择）。支持 `//` 注释。

```jsonc
[
  {
    "name": "default",
    "host": "192.168.70.48",
    "port": 22,
    "username": "ubuntu",
    "password": "123",
    "privateKeyPath": "",
    "passphrase": "",
    "localPath": "",                 // 默认工作区根目录
    "remotePath": "/home/ubuntu/ros2_ws",
    "mode": "mirror",                // mirror | mirror_pull | twoway
    "conflictPolicy": "newer",       // newer | local | remote | skip
    "autoSync": true,                // 保存即上传（uploadOnSave 为别名）
    "compareBeforeSync": true,       // 远端被改过则提示冲突，不覆盖
    "useHash": false,
    "idleTimeout": 30000,            // 空闲多少毫秒断开 SSH，0 不断开
    "ignore": ["**/.git/**", "**/.vscode/**"],
    "concurrency": 4
  }
]
```

- `password` 和 `passphrase` 以明文保存。插件会在 SSH 提示时自动填入，留空时弹窗输入。不要把这个文件提交到 git，创建配置时插件会提示加入 `.gitignore`。
- `ignore` 规则：`build` 匹配任意层级中名为 build 的文件或目录；`*.pyc` 是名称通配；`src/gen` 从根目录起匹配；`**/a/b` 匹配任意层级。结尾的 `/**` 或 `/` 会被去掉，所以 `**/.git/**` 等同于 `**/.git`。
- 同步多个目录时，把 `localPath` 和 `remotePath` 都写成数组，两者按顺序一一对应，数量必须相同：

  ```jsonc
  "localPath": ["src", "config"],
  "remotePath": ["/home/ubuntu/ros2_ws/src", "/home/ubuntu/ros2_ws/config"],
  ```

  快速同步会依次处理每一对目录；保存自动上传按文件所在的目录对上传，不在任何目录内的文件不同步；对比窗口顶部的"目录"下拉框用于切换当前查看的目录对。目录之间不能重复或互相嵌套。
- 修改配置文件后立即生效。连接参数变化时会断开旧连接。

## 使用

| 入口 | 作用 |
|------|------|
| 状态栏 `⇄ default ⚡` | 当前配置与连接状态，⚡ 表示保存自动同步已开启；点击可切换配置或开关 |
| 状态栏 / 编辑器标题栏 `同步` | **快速同步**：不打开窗口，对比后按 `mode` 执行上传/下载。删除项和未自动解决的冲突不执行，弹出提示，可打开对比窗口确认 |
| 编辑器标题栏 `打开对比窗口` | 打开与桌面版相同的对比窗口：模式、冲突、哈希、忽略、过滤标签、差异树、Diff、同步选中、速度统计。Diff 中的"VS Code 对比"按钮会用内置差异编辑器打开 |
| `SyncUI: 切换保存自动同步` | 修改当前配置的 `autoSync` 并写回 json |
| 资源管理器右键 `上传到远程` | 上传选中的文件或目录（经过忽略规则过滤） |
| `SyncUI: 部署 / 升级远端工具`、`断开连接`、`显示日志` | 维护操作 |

保存自动上传只处理被保存的文件（300 ms 内的多次保存会合并），不做全量扫描。`compareBeforeSync` 开启时，如果远端文件自上次同步后被改过，插件不会覆盖，而是提示"查看差异 / 强制上传 / 打开对比窗口"。`mode` 为 `mirror_pull` 时不会自动上传。

首次连接会弹出主机指纹确认框。远端缺少 Agent 时，插件会提示一键部署（写入 `~/.local/share/syncui/agent`）。两端都需要 rsync 3.2.0 或以上版本。

## 构建

```bash
./scripts/build-vscode.sh      # 生成 extension/syncui-vscode-<版本>.vsix
code --install-extension extension/syncui-vscode-*.vsix
```

目前只支持 Linux x86_64 本机，远端支持 x86_64 和 ARM64。插件的设置、主机指纹、基线和诊断日志保存在 VS Code 的 globalStorage 目录中，与桌面版互不影响。

## 结构

- `crates/sync-app`：协调器与 SSH 传输，桌面版和插件共用，通过 `Host` trait 接入宿主。包含 `syncui-daemon`（stdio JSON-RPC）。
- `extension/src`：插件代码，包括配置解析 `config.ts`、daemon 客户端 `daemon.ts` 和命令 / Webview `extension.ts`。
- `src/`：React 界面。`bridge.ts` 在 Tauri IPC 和 Webview postMessage 之间切换，`npm run build:webview` 输出到 `extension/media`。
