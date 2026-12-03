//! Persist UI preferences under the app config directory
//! (Linux: `~/.config/com.syncui.app/settings.json`).

use serde::{Deserialize, Serialize};
use crate::coordinator::RemoteEndpoint;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

const SETTINGS_FILE: &str = "settings.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub remote_endpoint: Option<crate::coordinator::RemoteEndpoint>,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_conflict")]
    pub conflict_policy: String,
    #[serde(default)]
    pub use_hash: bool,
    #[serde(default = "default_concurrency")]
    pub concurrency: usize,
    #[serde(default = "default_ignore")]
    pub ignore_text: String,
    #[serde(default)]
    pub local_path: String,
    #[serde(default)]
    pub remote_path: String,
    /// SSH profile id → local directory. `None` only for files written before this field existed.
    #[serde(default)]
    pub local_paths_by_profile_id: Option<HashMap<String, String>>,
}

fn default_mode() -> String {
    "mirror".to_string()
}

fn default_conflict() -> String {
    "newer".to_string()
}

fn default_concurrency() -> usize {
    4
}

fn default_ignore() -> String {
    ".git, node_modules, .venv, __pycache__, target, dist, .DS_Store".to_string()
}

impl Default for AppSettings {
    fn default() -> Self {
        AppSettings {
            remote_endpoint: None,
            mode: default_mode(),
            conflict_policy: default_conflict(),
            use_hash: false,
            concurrency: default_concurrency(),
            ignore_text: default_ignore(),
            local_path: String::new(),
            remote_path: String::new(),
            local_paths_by_profile_id: None,
        }
    }
}

impl AppSettings {
    /// Files without the per-profile map bind the old `local_path` to the last SSH profile, if any.
    fn migrated(mut self) -> Self {
        if self.local_paths_by_profile_id.is_none() {
            let mut paths = HashMap::new();
            if let Some(RemoteEndpoint::Ssh { profile_id, .. }) = &self.remote_endpoint {
                if !profile_id.is_empty() && !self.local_path.is_empty() {
                    paths.insert(profile_id.clone(), self.local_path.clone());
                }
            }
            self.local_paths_by_profile_id = Some(paths);
        }
        self
    }
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法定位配置目录: {e}"))?;
    Ok(dir.join(SETTINGS_FILE))
}

/// Load settings; missing or corrupt file → defaults.
pub fn load(app: &AppHandle) -> AppSettings {
    let Ok(path) = settings_path(app) else {
        return AppSettings::default().migrated();
    };
    fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<AppSettings>(&s).ok())
        .unwrap_or_default()
        .migrated()
}

/// Persist settings to disk (creates parent dirs as needed).
pub fn save(app: &AppHandle, settings: &AppSettings) -> Result<(), String> {
    let path = settings_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let data =
        serde_json::to_string_pretty(settings).map_err(|e| format!("序列化配置失败: {e}"))?;
    fs::write(&path, data).map_err(|e| format!("写入配置失败: {e}"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn old_settings_keep_filesystem_mode_and_preferences() {
        let s:super::AppSettings=serde_json::from_str(r#"{"mode":"twoway","localPath":"/a","remotePath":"/b","useHash":true,"ignoreText":".git"}"#).unwrap();
        assert!(s.remote_endpoint.is_none());
        assert_eq!(s.mode, "twoway");
        assert_eq!(s.remote_path, "/b");
        assert!(s.use_hash);
    }
}
