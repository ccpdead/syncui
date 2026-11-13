//! Headless SyncUI backend for the VS Code extension.
//!
//! Protocol: one JSON object per line on stdin/stdout.
//! - request  `{"id":1,"method":"compare_dirs","params":{...}}`
//! - response `{"id":1,"result":...}` or `{"id":1,"error":"..."}`
//! - event    `{"event":"sync-progress","payload":...}`
//!
//! Params use the same camelCase names as the Tauri commands.
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{BufRead, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use sync_app::{
    coordinator::{self, Coordinator, RemoteEndpoint},
    engine::CompareOptions,
    ssh::{self, SshState},
    App, Host,
};
use sync_core::endpoint::Stamp;

struct DaemonHost {
    out: Arc<Mutex<std::io::Stdout>>,
    config: PathBuf,
    resources: PathBuf,
    ssh: SshState,
    coordinator: Coordinator,
}
impl DaemonHost {
    fn write(&self, v: &Value) {
        let mut out = self.out.lock().unwrap();
        let _ = serde_json::to_writer(&mut *out, v);
        let _ = out.write_all(b"\n");
        let _ = out.flush();
    }
}
impl Host for DaemonHost {
    fn emit_value(&self, event: &str, payload: Value) {
        self.write(&json!({"event": event, "payload": payload}));
    }
    fn config_dir(&self) -> Result<PathBuf, String> {
        Ok(self.config.clone())
    }
    fn resource(&self, archive: &str) -> Result<PathBuf, String> {
        let p = self.resources.join(archive);
        if p.is_file() {
            Ok(p)
        } else {
            Err(format!("插件缺少资源 {}", p.display()))
        }
    }
    fn ssh(&self) -> &SshState {
        &self.ssh
    }
    fn coordinator(&self) -> &Coordinator {
        &self.coordinator
    }
}

#[derive(Default)]
struct Tasks {
    compare: Mutex<Option<Arc<AtomicBool>>>,
    sync: Mutex<Option<Arc<AtomicBool>>>,
    upload: Mutex<Option<Arc<AtomicBool>>>,
}
fn begin(slot: &Mutex<Option<Arc<AtomicBool>>>) -> Arc<AtomicBool> {
    let mut s = slot.lock().unwrap();
    if let Some(old) = s.take() {
        old.store(true, Ordering::Relaxed)
    }
    let c = Arc::new(AtomicBool::new(false));
    *s = Some(c.clone());
    c
}
fn cancel(slot: &Mutex<Option<Arc<AtomicBool>>>) {
    if let Some(c) = slot.lock().unwrap().as_ref() {
        c.store(true, Ordering::Relaxed)
    }
}

fn arg<T: for<'de> Deserialize<'de>>(p: &Value, name: &str) -> Result<T, String> {
    serde_json::from_value(p.get(name).cloned().unwrap_or(Value::Null))
        .map_err(|e| format!("参数 {name} 无效: {e}"))
}
fn remote(p: &Value) -> Result<RemoteEndpoint, String> {
    let endpoint: Option<RemoteEndpoint> = arg(p, "remoteEndpoint")?;
    Ok(match endpoint {
        Some(e) => e,
        None => RemoteEndpoint::Filesystem {
            path: arg(p, "remote")?,
        },
    })
}
fn options(p: &Value) -> Result<CompareOptions, String> {
    Ok(arg::<Option<CompareOptions>>(p, "options")?.unwrap_or_default())
}
fn connection(app: &App, id: &str) -> Result<Arc<ssh::Connection>, String> {
    app.ssh()
        .connections
        .lock()
        .unwrap()
        .get(id)
        .cloned()
        .ok_or_else(|| "请先连接 SSH".into())
}
fn to_value<T: serde::Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

fn dispatch(app: &App, tasks: &Tasks, method: &str, p: &Value) -> Result<Value, String> {
    match method {
        "hello" => Ok(json!({"version": env!("CARGO_PKG_VERSION")})),
        "compare_dirs" => {
            let c = begin(&tasks.compare);
            to_value(coordinator::compare(
                app,
                app.coordinator(),
                arg(p, "local")?,
                remote(p)?,
                options(p)?,
                &c,
            )?)
        }
        "sync_entries" => {
            let c = begin(&tasks.sync);
            let concurrency: Option<usize> = arg(p, "concurrency")?;
            to_value(coordinator::sync(
                app,
                app.coordinator(),
                &arg::<String>(p, "comparisonId")?,
                arg(p, "selectedPaths")?,
                arg(p, "conflictPolicy")?,
                concurrency.unwrap_or(4).clamp(1, 32),
                &c,
            )?)
        }
        "upload_paths" => {
            let c = begin(&tasks.upload);
            to_value(coordinator::upload_paths(
                app,
                &arg::<String>(p, "local")?,
                &remote(p)?,
                arg(p, "paths")?,
                &options(p)?,
                arg::<Option<bool>>(p, "checkRemote")?.unwrap_or(true),
                &c,
            )?)
        }
        "cancel_compare" => {
            cancel(&tasks.compare);
            Ok(Value::Null)
        }
        "cancel_sync" => {
            cancel(&tasks.sync);
            cancel(&tasks.upload);
            Ok(Value::Null)
        }
        "read_file_pair" => to_value(coordinator::read_pair(
            app,
            &arg::<String>(p, "local")?,
            &remote(p)?,
            &arg::<String>(p, "relPath")?,
        )?),
        "write_file_text" => to_value(coordinator::write(
            app,
            app.coordinator(),
            &arg::<String>(p, "local")?,
            &remote(p)?,
            &arg::<String>(p, "relPath")?,
            &arg::<String>(p, "side")?,
            &arg::<String>(p, "content")?,
            &arg::<Option<Stamp>>(p, "expected")?,
        )?),
        "compare_one_entry" => to_value(coordinator::compare_one(
            app,
            &arg::<String>(p, "local")?,
            &remote(p)?,
            &arg::<String>(p, "relPath")?,
            &options(p)?,
        )?),
        "connect_ssh" => {
            let state = app.coordinator();
            let _guard = state
                .lock
                .try_lock()
                .map_err(|_| "请先结束正在执行的目录任务")?;
            state.sessions.lock().unwrap().clear();
            let c = ssh::connect(app, app.ssh(), arg(p, "profile")?, arg(p, "password")?)?;
            let info = c.info.lock().unwrap().clone();
            to_value(info)
        }
        "ssh_status" => {
            let id: String = arg(p, "id")?;
            let c = app.ssh().connections.lock().unwrap().get(&id).cloned();
            Ok(match c {
                Some(c) if c.ensure_alive().is_ok() => to_value(c.info.lock().unwrap().clone())?,
                _ => Value::Null,
            })
        }
        "ssh_auth_reply" => {
            let id: String = arg(p, "id")?;
            app.ssh()
                .pending
                .lock()
                .unwrap()
                .remove(&id)
                .ok_or("认证请求已过期")?
                .send(arg(p, "answer")?)
                .map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "disconnect_ssh" => {
            let state = app.coordinator();
            let _guard = state
                .lock
                .try_lock()
                .map_err(|_| "请先取消正在执行的任务")?;
            state.sessions.lock().unwrap().clear();
            app.ssh()
                .connections
                .lock()
                .unwrap()
                .remove(&arg::<String>(p, "id")?);
            Ok(Value::Null)
        }
        "deploy_ssh_agent" => {
            let state = app.coordinator();
            let _guard = state.lock.try_lock().map_err(|_| "请等待目录任务结束")?;
            let c = connection(app, &arg::<String>(p, "id")?)?;
            to_value(ssh::deploy(app, &c)?)
        }
        "browse_ssh" => {
            let c = connection(app, &arg::<String>(p, "id")?)?;
            let path: String = arg(p, "path")?;
            let root = if path.is_empty() {
                c.info.lock().unwrap().home.clone()
            } else {
                path
            };
            c.request(
                &root,
                sync_core::protocol::Operation::Browse,
                &AtomicBool::new(false),
                &mut |_| {},
            )
        }
        _ => Err(format!("未知方法: {method}")),
    }
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version") {
        println!("syncui-daemon {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from))
        .unwrap_or_default();
    let config = flag(&args, "--config-dir")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".config/syncui-vscode")
        });
    let resources = flag(&args, "--resource-dir")
        .map(PathBuf::from)
        .unwrap_or_else(|| exe_dir.join("resources"));
    let host = Arc::new(DaemonHost {
        out: Arc::new(Mutex::new(std::io::stdout())),
        config,
        resources,
        ssh: SshState::default(),
        coordinator: Coordinator::default(),
    });
    let app: App = host.clone();
    let tasks = Arc::new(Tasks::default());
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("无效请求: {e}");
                continue;
            }
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let method = request["method"].as_str().unwrap_or_default().to_owned();
        let params = request.get("params").cloned().unwrap_or(Value::Null);
        let app = app.clone();
        let host = host.clone();
        let tasks = tasks.clone();
        // Requests may block (compare, auth prompts); each runs on its own thread
        // so cancel and auth replies are handled while they wait.
        std::thread::spawn(move || {
            let reply = match dispatch(&app, &tasks, &method, &params) {
                Ok(result) => json!({"id": id, "result": result}),
                Err(error) => json!({"id": id, "error": error}),
            };
            host.write(&reply);
        });
    }
    // stdin closed: the extension host exited. Drop connections to stop ssh masters.
    app.ssh().connections.lock().unwrap().clear();
}
