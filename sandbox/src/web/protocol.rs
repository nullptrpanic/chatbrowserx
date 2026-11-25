#[cfg(any(target_os = "macos", test))]
use crate::audit::AuditEvent;
use crate::audit::{AuditSnapshot, ExecutionId, ExecutionRecord};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum ClientMessage {
    Auth { token: String },
    ClearExecutions,
    LoadOutput { execution_id: ExecutionId },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum ServerMessage {
    Snapshot {
        snapshot: AuditSnapshot,
    },
    Execution {
        execution: ExecutionRecord,
    },
    #[cfg(any(target_os = "macos", test))]
    Event {
        event: AuditEvent,
    },
    Output {
        execution_id: ExecutionId,
        stdout: String,
        stderr: String,
        stdout_truncated: bool,
        stderr_truncated: bool,
    },
    ExecutionsCleared,
    Error {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        execution_id: Option<ExecutionId>,
    },
}
