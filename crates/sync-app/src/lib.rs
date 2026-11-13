//! Coordinator and SSH transport shared by the Tauri desktop app and the
//! headless VS Code daemon. Hosts plug in through [`host::Host`].
pub mod coordinator;
pub mod credentials;
pub mod host;
pub mod ssh;
pub mod engine {
    pub use sync_core::engine::*;
}
pub mod diagnostics {
    pub use sync_core::diagnostics::*;
}
pub mod snapshot {
    pub use sync_core::snapshot::*;
}
pub use host::{App, Host};
