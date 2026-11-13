use std::{path::PathBuf, sync::Arc};
use sync_app::{coordinator::Coordinator, ssh::SshState, App, Host};
use tauri::{AppHandle, Emitter, Manager};

pub struct TauriHost {
    handle: AppHandle,
    ssh: SshState,
    coordinator: Coordinator,
}
impl TauriHost {
    pub fn new(handle: AppHandle) -> App {
        Arc::new(Self {
            handle,
            ssh: SshState::default(),
            coordinator: Coordinator::default(),
        })
    }
}
impl Host for TauriHost {
    fn emit_value(&self, event: &str, payload: serde_json::Value) {
        let _ = self.handle.emit(event, payload);
    }
    fn config_dir(&self) -> Result<PathBuf, String> {
        self.handle.path().app_config_dir().map_err(|e| e.to_string())
    }
    fn resource(&self, archive: &str) -> Result<PathBuf, String> {
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join(archive);
        let packaged = self
            .handle
            .path()
            .resource_dir()
            .map_err(|e| e.to_string())?
            .join("resources")
            .join(archive);
        if packaged.is_file() {
            Ok(packaged)
        } else if cfg!(debug_assertions) && dev.is_file() {
            Ok(dev)
        } else {
            let name = archive.trim_end_matches(".gz");
            Err(format!("安装包缺少 {name}；开发环境请运行 scripts/build-tools.sh"))
        }
    }
    fn ssh(&self) -> &SshState {
        &self.ssh
    }
    fn coordinator(&self) -> &Coordinator {
        &self.coordinator
    }
}
