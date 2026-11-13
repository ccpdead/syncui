use crate::{coordinator::Coordinator, ssh::SshState};
use serde::Serialize;
use std::{path::PathBuf, sync::Arc};

/// Services the coordinator needs from its embedding application.
pub trait Host: Send + Sync + 'static {
    fn emit_value(&self, event: &str, payload: serde_json::Value);
    /// Directory for settings, known hosts, baselines and diagnostics.
    fn config_dir(&self) -> Result<PathBuf, String>;
    /// Path of a bundled gzip resource such as `syncui-bridge.gz`.
    fn resource(&self, archive: &str) -> Result<PathBuf, String>;
    fn ssh(&self) -> &SshState;
    fn coordinator(&self) -> &Coordinator;
}

pub type App = Arc<dyn Host>;

pub trait Emit {
    fn emit<T: Serialize>(&self, event: &str, payload: T) -> Result<(), String>;
}
impl Emit for App {
    fn emit<T: Serialize>(&self, event: &str, payload: T) -> Result<(), String> {
        let value = serde_json::to_value(payload).map_err(|e| e.to_string())?;
        self.emit_value(event, value);
        Ok(())
    }
}
