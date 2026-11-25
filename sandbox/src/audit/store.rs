#[cfg(any(target_os = "macos", test))]
use super::model::AuditEventData;
use super::model::{
    AuditEvent, AuditSnapshot, AuditUpdate, ExecutionFinish, ExecutionId, ExecutionOutput,
    ExecutionRecord, ExecutionStart, ExecutionStatus, PersistedRecord,
};
use anyhow::{Context, Result, anyhow, bail};
use std::collections::{HashMap, VecDeque};
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, oneshot};
use uuid::Uuid;

const MAX_EXECUTIONS_IN_MEMORY: usize = 2_048;
const MAX_EVENTS_IN_MEMORY: usize = 65_536;
const MAX_CACHED_FULL_OUTPUTS: usize = 32;
const MAX_RECEIPTS_IN_MEMORY: usize = 8_192;
const VIEWER_PREVIEW_BYTES: usize = 32 * 1024;
const UPDATE_CAPACITY: usize = 1_024;

#[derive(Clone)]
pub(crate) struct AuditLog {
    inner: Arc<Mutex<State>>,
    writer: Option<AuditWriter>,
    updates: broadcast::Sender<AuditUpdate>,
}

#[derive(Clone)]
struct AuditWriter {
    tx: mpsc::Sender<WriteCommand>,
}

enum ExecutionPatch {
    ProcessIdentity {
        pid: Option<u32>,
        ppid: Option<u32>,
    },
    UserCommandStarted {
        timestamp_ms: u64,
    },
    Finish {
        finish: ExecutionFinish,
        finished_at_ms: u64,
    },
}

impl ExecutionPatch {
    fn apply(self, execution: &mut ExecutionRecord) {
        match self {
            Self::ProcessIdentity { pid, ppid } => {
                execution.pid = pid;
                execution.ppid = ppid;
            }
            Self::UserCommandStarted { timestamp_ms } => {
                execution.user_command_started_at_ms = Some(timestamp_ms);
            }
            Self::Finish {
                finish,
                finished_at_ms,
            } => {
                execution.status = finish.status;
                execution.exit_code = finish.exit_code;
                execution.duration_ms = Some(finish.duration_ms);
                execution.finished_at_ms = Some(finished_at_ms);
                execution.stdout = finish.stdout;
                execution.stderr = finish.stderr;
                execution.stdout_truncated = finish.stdout_truncated;
                execution.stderr_truncated = finish.stderr_truncated;
            }
        }
    }
}

enum ReplySender<T> {
    #[cfg(test)]
    Sync(mpsc::SyncSender<Result<T, String>>),
    Async(oneshot::Sender<Result<T, String>>),
}

impl<T> ReplySender<T> {
    fn send(self, result: Result<T>) {
        let mapped = result.map_err(|error| format!("{error:#}"));
        match self {
            #[cfg(test)]
            Self::Sync(tx) => {
                let _ = tx.send(mapped);
            }
            Self::Async(tx) => {
                let _ = tx.send(mapped);
            }
        }
    }
}

enum WriteCommand {
    StartExecution {
        redacted_command: String,
        cwd: Option<PathBuf>,
        request_id: Option<String>,
        reply: ReplySender<ExecutionStart>,
    },
    UpdateExecution {
        id: ExecutionId,
        patch: ExecutionPatch,
        reply: ReplySender<()>,
    },
    #[cfg(any(target_os = "macos", test))]
    RecordEvent {
        execution_id: ExecutionId,
        timestamp_ms: u64,
        data: AuditEventData,
        reply: ReplySender<AuditEvent>,
    },
    ClearExecutions {
        reply: ReplySender<()>,
    },
    Flush {
        reply: ReplySender<()>,
    },
}

/// Runs all audit mutations sequentially on a dedicated OS thread:
/// 1. Reads/validates under a brief `Mutex<State>` (zero disk I/O under the lock).
/// 2. Persists and flushes `audit.jsonl` without holding `Mutex<State>`.
/// 3. Commits to `Mutex<State>` and broadcasts ONLY after disk persistence succeeds.
impl AuditWriter {
    fn spawn(
        mut file: File,
        inner: Arc<Mutex<State>>,
        updates: broadcast::Sender<AuditUpdate>,
    ) -> Result<Self> {
        let (tx, rx) = mpsc::channel::<WriteCommand>();
        std::thread::Builder::new()
            .name("audit-writer".to_owned())
            .spawn(move || {
                while let Ok(command) = rx.recv() {
                    match command {
                        WriteCommand::StartExecution {
                            redacted_command,
                            cwd,
                            request_id,
                            reply,
                        } => {
                            let result = handle_start_execution(
                                &mut file,
                                &inner,
                                &updates,
                                redacted_command,
                                cwd,
                                request_id,
                            );
                            reply.send(result);
                        }
                        WriteCommand::UpdateExecution { id, patch, reply } => {
                            let result =
                                handle_update_execution(&mut file, &inner, &updates, id, patch);
                            reply.send(result);
                        }
                        #[cfg(any(target_os = "macos", test))]
                        WriteCommand::RecordEvent {
                            execution_id,
                            timestamp_ms,
                            data,
                            reply,
                        } => {
                            let result = handle_record_event(
                                &mut file,
                                &inner,
                                &updates,
                                execution_id,
                                timestamp_ms,
                                data,
                            );
                            reply.send(result);
                        }
                        WriteCommand::ClearExecutions { reply } => {
                            let result = handle_clear_executions(&mut file, &inner, &updates);
                            reply.send(result);
                        }
                        WriteCommand::Flush { reply } => {
                            let result = file.flush().context("failed to flush audit log");
                            reply.send(result);
                        }
                    }
                }
            })
            .context("failed to spawn audit log writer thread")?;
        Ok(Self { tx })
    }

    #[cfg(test)]
    fn call_sync<T>(&self, build: impl FnOnce(ReplySender<T>) -> WriteCommand) -> Result<T> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.tx
            .send(build(ReplySender::Sync(reply_tx)))
            .map_err(|_| anyhow!("audit log writer thread is unavailable"))?;
        reply_rx
            .recv()
            .map_err(|_| anyhow!("audit log writer thread exited unexpectedly"))?
            .map_err(|message| anyhow!(message))
    }

    async fn call_async<T>(&self, build: impl FnOnce(ReplySender<T>) -> WriteCommand) -> Result<T> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(build(ReplySender::Async(reply_tx)))
            .map_err(|_| anyhow!("audit log writer thread is unavailable"))?;
        reply_rx
            .await
            .map_err(|_| anyhow!("audit log writer thread exited unexpectedly"))?
            .map_err(|message| anyhow!(message))
    }
}

fn persist_record(file: &mut File, record: &PersistedRecord) -> Result<()> {
    let mut line = serde_json::to_vec(record).context("failed to serialize audit record")?;
    line.push(b'\n');
    file.write_all(&line)
        .context("failed to append audit record")?;
    file.flush().context("failed to flush audit record")?;
    Ok(())
}

fn lock_state(inner: &Mutex<State>) -> Result<MutexGuard<'_, State>> {
    inner
        .lock()
        .map_err(|_| anyhow!("audit log lock is poisoned"))
}

fn handle_start_execution(
    file: &mut File,
    inner: &Mutex<State>,
    updates: &broadcast::Sender<AuditUpdate>,
    redacted_command: String,
    cwd: Option<PathBuf>,
    request_id: Option<String>,
) -> Result<ExecutionStart> {
    if let Some(req_id) = request_id.as_deref() {
        let lookup = lock_state(inner)?.lookup_receipt_in_memory(req_id);
        match lookup {
            ReceiptLookup::Hit(execution) => {
                return Ok(ExecutionStart::Existing(Box::new(execution)));
            }
            ReceiptLookup::DiskById { path, id } => {
                file.flush().context("failed to flush audit log")?;
                let execution = resolve_disk_receipt_by_id_direct(inner, &path, id)?;
                return Ok(ExecutionStart::Existing(Box::new(execution)));
            }
            ReceiptLookup::DiskByRequestId { path } => {
                file.flush().context("failed to flush audit log")?;
                if let Some(execution) =
                    resolve_disk_receipt_by_request_id_direct(inner, &path, req_id)?
                {
                    return Ok(ExecutionStart::Existing(Box::new(execution)));
                }
            }
            ReceiptLookup::MissingBackingStore => {
                bail!("execution receipt is no longer in memory");
            }
            ReceiptLookup::NotFound => {}
        }
    }
    let execution = ExecutionRecord {
        id: Uuid::new_v4(),
        request_id,
        command: redacted_command,
        cwd,
        pid: None,
        ppid: None,
        user_command_started_at_ms: None,
        started_at_ms: unix_time_ms()?,
        finished_at_ms: None,
        duration_ms: None,
        status: ExecutionStatus::Running,
        exit_code: None,
        stdout: String::new(),
        stderr: String::new(),
        stdout_truncated: false,
        stderr_truncated: false,
        output_preview: false,
        process_events: 0,
        file_events: 0,
        network_events: 0,
    };
    let id = execution.id;
    persist_record(file, &PersistedRecord::Execution(execution.clone()))?;
    let viewer_execution = preview_record(&execution);
    let mut state = lock_state(inner)?;
    state.remember(execution);
    let _ = updates.send(AuditUpdate::Execution {
        execution: viewer_execution,
    });
    Ok(ExecutionStart::Started(id))
}

fn handle_update_execution(
    file: &mut File,
    inner: &Mutex<State>,
    updates: &broadcast::Sender<AuditUpdate>,
    id: ExecutionId,
    patch: ExecutionPatch,
) -> Result<()> {
    let mut execution = lock_state(inner)?
        .execution(id)
        .cloned()
        .context("unknown audit execution")?;
    patch.apply(&mut execution);
    persist_record(file, &PersistedRecord::Execution(execution.clone()))?;
    let viewer_execution = preview_record(&execution);
    let mut state = lock_state(inner)?;
    let visible = !state.hidden_executions.contains_key(&id);
    state.remember(execution);
    if visible {
        let _ = updates.send(AuditUpdate::Execution {
            execution: viewer_execution,
        });
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn handle_record_event(
    file: &mut File,
    inner: &Mutex<State>,
    updates: &broadcast::Sender<AuditUpdate>,
    execution_id: ExecutionId,
    timestamp_ms: u64,
    data: AuditEventData,
) -> Result<AuditEvent> {
    let event = {
        let state = lock_state(inner)?;
        if !state.executions.contains_key(&execution_id)
            && !state.hidden_executions.contains_key(&execution_id)
        {
            bail!("unknown audit execution {execution_id}");
        }
        AuditEvent {
            sequence: state.next_sequence,
            execution_id,
            timestamp_ms,
            data,
        }
    };
    persist_record(file, &PersistedRecord::Event(event.clone()))?;
    let mut state = lock_state(inner)?;
    state.next_sequence += 1;
    if let Some(execution) = state.executions.get_mut(&execution_id) {
        event.data.increment_count(execution);
        state.events.push_back(event.clone());
        trim_front(&mut state.events, MAX_EVENTS_IN_MEMORY);
        let _ = updates.send(AuditUpdate::Event {
            event: event.clone(),
        });
    } else if let Some(hidden) = state.hidden_executions.get_mut(&execution_id) {
        event.data.increment_count(hidden);
    }
    Ok(event)
}

fn handle_clear_executions(
    file: &mut File,
    inner: &Mutex<State>,
    updates: &broadcast::Sender<AuditUpdate>,
) -> Result<()> {
    persist_record(file, &PersistedRecord::ExecutionsCleared)?;
    let mut state = lock_state(inner)?;
    state.hide_executions();
    let _ = updates.send(AuditUpdate::ExecutionsCleared);
    Ok(())
}

enum ReceiptLookup {
    Hit(ExecutionRecord),
    NotFound,
    DiskById { path: PathBuf, id: ExecutionId },
    DiskByRequestId { path: PathBuf },
    MissingBackingStore,
}

enum OutputLookup {
    Hit(ExecutionOutput),
    NotFound,
    DiskById { path: PathBuf, id: ExecutionId },
}

struct State {
    path: Option<PathBuf>,
    // Creation order of visible executions; O(1) lookup via `executions`.
    execution_order: VecDeque<ExecutionId>,
    executions: HashMap<ExecutionId, ExecutionRecord>,
    receipts: HashMap<String, ExecutionId>,
    receipt_order: VecDeque<String>,
    receipts_evicted: bool,
    max_receipts_in_memory: usize,
    recent_full_outputs: VecDeque<ExecutionOutput>,
    events: VecDeque<AuditEvent>,
    hidden_executions: HashMap<ExecutionId, ExecutionRecord>,
    next_sequence: u64,
}

impl AuditLog {
    pub(crate) fn open(path: &Path) -> Result<Self> {
        Self::open_with_receipt_limit(path, MAX_RECEIPTS_IN_MEMORY)
    }

    pub(super) fn open_with_receipt_limit(
        path: &Path,
        max_receipts_in_memory: usize,
    ) -> Result<Self> {
        if let Some(parent) = path.parent().filter(|path| !path.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).with_context(|| {
                format!("failed to create audit log directory {}", parent.display())
            })?;
        }
        let state = load(path, max_receipts_in_memory.max(1))?;
        let mut file = OpenOptions::new()
            .create(true)
            .read(true)
            .append(true)
            .open(path)
            .with_context(|| format!("failed to open audit log {}", path.display()))?;
        // Preserve an unterminated record (valid or partial), but never join the next record to it.
        if file.metadata()?.len() > 0 {
            file.seek(SeekFrom::End(-1))?;
            let mut last = [0];
            file.read_exact(&mut last)?;
            if last[0] != b'\n' {
                file.write_all(b"\n")
                    .context("failed to repair audit log boundary")?;
                file.flush()?;
            }
        }
        let inner = Arc::new(Mutex::new(state));
        let (updates, _) = broadcast::channel(UPDATE_CAPACITY);
        let writer = AuditWriter::spawn(file, Arc::clone(&inner), updates.clone())?;
        Ok(Self {
            inner,
            writer: Some(writer),
            updates,
        })
    }

    #[cfg(test)]
    pub(crate) fn in_memory() -> Self {
        let (updates, _) = broadcast::channel(UPDATE_CAPACITY);
        Self {
            inner: Arc::new(Mutex::new(State::default())),
            writer: None,
            updates,
        }
    }

    #[cfg(test)]
    pub(crate) fn start_execution(
        &self,
        command: impl Into<String>,
        cwd: Option<PathBuf>,
    ) -> Result<ExecutionId> {
        match self.start_execution_once(command, cwd, None)? {
            ExecutionStart::Started(id) => Ok(id),
            ExecutionStart::Existing(_) => {
                unreachable!("an execution without a request ID is unique")
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn start_execution_once(
        &self,
        command: impl Into<String>,
        cwd: Option<PathBuf>,
        request_id: Option<String>,
    ) -> Result<ExecutionStart> {
        let redacted_command = redact_command(&command.into());
        if let Some(writer) = &self.writer {
            if let Some(req_id) = request_id.as_deref()
                && let ReceiptLookup::Hit(execution) = self.lock()?.lookup_receipt_in_memory(req_id)
            {
                return Ok(ExecutionStart::Existing(Box::new(execution)));
            }
            return writer.call_sync(|reply| WriteCommand::StartExecution {
                redacted_command,
                cwd,
                request_id,
                reply,
            });
        }
        self.start_execution_in_memory(redacted_command, cwd, request_id)
    }

    pub(crate) async fn start_execution_once_async(
        &self,
        command: impl Into<String>,
        cwd: Option<PathBuf>,
        request_id: Option<String>,
    ) -> Result<ExecutionStart> {
        let redacted_command = redact_command(&command.into());
        if let Some(writer) = &self.writer {
            if let Some(req_id) = request_id.as_deref()
                && let ReceiptLookup::Hit(execution) = self.lock()?.lookup_receipt_in_memory(req_id)
            {
                return Ok(ExecutionStart::Existing(Box::new(execution)));
            }
            return writer
                .call_async(|reply| WriteCommand::StartExecution {
                    redacted_command,
                    cwd,
                    request_id,
                    reply,
                })
                .await;
        }
        self.start_execution_in_memory(redacted_command, cwd, request_id)
    }

    fn start_execution_in_memory(
        &self,
        redacted_command: String,
        cwd: Option<PathBuf>,
        request_id: Option<String>,
    ) -> Result<ExecutionStart> {
        let mut state = self.lock()?;
        if let Some(req_id) = request_id.as_deref() {
            match state.lookup_receipt_in_memory(req_id) {
                ReceiptLookup::Hit(execution) => {
                    return Ok(ExecutionStart::Existing(Box::new(execution)));
                }
                ReceiptLookup::MissingBackingStore => {
                    bail!("execution receipt is no longer in memory");
                }
                ReceiptLookup::NotFound => {}
                ReceiptLookup::DiskById { .. } | ReceiptLookup::DiskByRequestId { .. } => {
                    unreachable!("in-memory audit log has no backing file")
                }
            }
        }
        let execution = ExecutionRecord {
            id: Uuid::new_v4(),
            request_id,
            command: redacted_command,
            cwd,
            pid: None,
            ppid: None,
            user_command_started_at_ms: None,
            started_at_ms: unix_time_ms()?,
            finished_at_ms: None,
            duration_ms: None,
            status: ExecutionStatus::Running,
            exit_code: None,
            stdout: String::new(),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
            output_preview: false,
            process_events: 0,
            file_events: 0,
            network_events: 0,
        };
        let id = execution.id;
        let viewer_execution = preview_record(&execution);
        state.remember(execution);
        let _ = self.updates.send(AuditUpdate::Execution {
            execution: viewer_execution,
        });
        Ok(ExecutionStart::Started(id))
    }

    #[cfg(test)]
    pub(crate) fn execution_by_request_id(
        &self,
        request_id: &str,
    ) -> Result<Option<ExecutionRecord>> {
        let lookup = self.lock()?.lookup_receipt_in_memory(request_id);
        match lookup {
            ReceiptLookup::Hit(execution) => Ok(Some(execution)),
            ReceiptLookup::NotFound => Ok(None),
            ReceiptLookup::MissingBackingStore => {
                bail!("execution receipt is no longer in memory")
            }
            ReceiptLookup::DiskById { path, id } => {
                self.flush_writer_sync()?;
                Ok(Some(self.resolve_disk_receipt_by_id_sync(&path, id)?))
            }
            ReceiptLookup::DiskByRequestId { path } => {
                self.flush_writer_sync()?;
                self.resolve_disk_receipt_by_request_id_sync(&path, request_id)
            }
        }
    }

    pub(crate) async fn execution_by_request_id_async(
        &self,
        request_id: &str,
    ) -> Result<Option<ExecutionRecord>> {
        let lookup = self.lock()?.lookup_receipt_in_memory(request_id);
        match lookup {
            ReceiptLookup::Hit(execution) => Ok(Some(execution)),
            ReceiptLookup::NotFound => Ok(None),
            ReceiptLookup::MissingBackingStore => {
                bail!("execution receipt is no longer in memory")
            }
            ReceiptLookup::DiskById { path, id } => {
                self.flush_writer_async().await?;
                let execution = self.resolve_disk_receipt_by_id_async(path, id).await?;
                Ok(Some(execution))
            }
            ReceiptLookup::DiskByRequestId { path } => {
                self.flush_writer_async().await?;
                self.resolve_disk_receipt_by_request_id_async(path, request_id.to_owned())
                    .await
            }
        }
    }

    pub(crate) async fn execution_output_async(
        &self,
        id: ExecutionId,
    ) -> Result<Option<ExecutionOutput>> {
        let lookup = self.lock()?.lookup_output_in_memory(id);
        match lookup {
            OutputLookup::Hit(output) => Ok(Some(output)),
            OutputLookup::NotFound => Ok(None),
            OutputLookup::DiskById { path, id } => {
                self.flush_writer_async().await?;
                tokio::task::spawn_blocking(move || read_output_by_id_from_disk(&path, id))
                    .await
                    .context("audit output lookup task failed")?
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn record_process_identity(
        &self,
        id: ExecutionId,
        pid: Option<u32>,
        ppid: Option<u32>,
    ) -> Result<()> {
        let patch = ExecutionPatch::ProcessIdentity { pid, ppid };
        if let Some(writer) = &self.writer {
            return writer.call_sync(|reply| WriteCommand::UpdateExecution { id, patch, reply });
        }
        self.update_execution_in_memory(id, patch)
    }

    pub(crate) async fn record_process_identity_async(
        &self,
        id: ExecutionId,
        pid: Option<u32>,
        ppid: Option<u32>,
    ) -> Result<()> {
        let patch = ExecutionPatch::ProcessIdentity { pid, ppid };
        if let Some(writer) = &self.writer {
            return writer
                .call_async(|reply| WriteCommand::UpdateExecution { id, patch, reply })
                .await;
        }
        self.update_execution_in_memory(id, patch)
    }

    #[cfg(test)]
    pub(crate) fn record_user_command_started(
        &self,
        id: ExecutionId,
        timestamp_ms: u64,
    ) -> Result<()> {
        let patch = ExecutionPatch::UserCommandStarted { timestamp_ms };
        if let Some(writer) = &self.writer {
            return writer.call_sync(|reply| WriteCommand::UpdateExecution { id, patch, reply });
        }
        self.update_execution_in_memory(id, patch)
    }

    #[cfg(target_os = "macos")]
    pub(crate) async fn record_user_command_started_async(
        &self,
        id: ExecutionId,
        timestamp_ms: u64,
    ) -> Result<()> {
        let patch = ExecutionPatch::UserCommandStarted { timestamp_ms };
        if let Some(writer) = &self.writer {
            return writer
                .call_async(|reply| WriteCommand::UpdateExecution { id, patch, reply })
                .await;
        }
        self.update_execution_in_memory(id, patch)
    }

    #[cfg(test)]
    pub(crate) fn finish_execution(&self, id: ExecutionId, finish: ExecutionFinish) -> Result<()> {
        let patch = ExecutionPatch::Finish {
            finish,
            finished_at_ms: unix_time_ms()?,
        };
        if let Some(writer) = &self.writer {
            return writer.call_sync(|reply| WriteCommand::UpdateExecution { id, patch, reply });
        }
        self.update_execution_in_memory(id, patch)
    }

    pub(crate) async fn finish_execution_async(
        &self,
        id: ExecutionId,
        finish: ExecutionFinish,
    ) -> Result<()> {
        let patch = ExecutionPatch::Finish {
            finish,
            finished_at_ms: unix_time_ms()?,
        };
        if let Some(writer) = &self.writer {
            return writer
                .call_async(|reply| WriteCommand::UpdateExecution { id, patch, reply })
                .await;
        }
        self.update_execution_in_memory(id, patch)
    }

    fn update_execution_in_memory(&self, id: ExecutionId, patch: ExecutionPatch) -> Result<()> {
        let mut state = self.lock()?;
        let mut execution = state
            .execution(id)
            .cloned()
            .context("unknown audit execution")?;
        patch.apply(&mut execution);
        let visible = !state.hidden_executions.contains_key(&id);
        let viewer_execution = preview_record(&execution);
        state.remember(execution);
        if visible {
            let _ = self.updates.send(AuditUpdate::Execution {
                execution: viewer_execution,
            });
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn record_event(
        &self,
        execution_id: ExecutionId,
        timestamp_ms: u64,
        data: AuditEventData,
    ) -> Result<AuditEvent> {
        if let Some(writer) = &self.writer {
            return writer.call_sync(|reply| WriteCommand::RecordEvent {
                execution_id,
                timestamp_ms,
                data,
                reply,
            });
        }
        self.record_event_in_memory(execution_id, timestamp_ms, data)
    }

    #[cfg(target_os = "macos")]
    pub(crate) async fn record_event_async(
        &self,
        execution_id: ExecutionId,
        timestamp_ms: u64,
        data: AuditEventData,
    ) -> Result<AuditEvent> {
        if let Some(writer) = &self.writer {
            return writer
                .call_async(|reply| WriteCommand::RecordEvent {
                    execution_id,
                    timestamp_ms,
                    data,
                    reply,
                })
                .await;
        }
        self.record_event_in_memory(execution_id, timestamp_ms, data)
    }

    #[cfg(any(target_os = "macos", test))]
    fn record_event_in_memory(
        &self,
        execution_id: ExecutionId,
        timestamp_ms: u64,
        data: AuditEventData,
    ) -> Result<AuditEvent> {
        let mut state = self.lock()?;
        if state.executions.contains_key(&execution_id) {
            let event = AuditEvent {
                sequence: state.next_sequence,
                execution_id,
                timestamp_ms,
                data,
            };
            state.next_sequence += 1;
            if let Some(execution) = state.executions.get_mut(&execution_id) {
                event.data.increment_count(execution);
            }
            state.events.push_back(event.clone());
            trim_front(&mut state.events, MAX_EVENTS_IN_MEMORY);
            let _ = self.updates.send(AuditUpdate::Event {
                event: event.clone(),
            });
            return Ok(event);
        }
        if state.hidden_executions.contains_key(&execution_id) {
            let event = AuditEvent {
                sequence: state.next_sequence,
                execution_id,
                timestamp_ms,
                data,
            };
            state.next_sequence += 1;
            if let Some(hidden) = state.hidden_executions.get_mut(&execution_id) {
                event.data.increment_count(hidden);
            }
            return Ok(event);
        }
        bail!("unknown audit execution {execution_id}");
    }

    #[cfg(test)]
    pub(crate) fn clear_executions(&self) -> Result<()> {
        if let Some(writer) = &self.writer {
            return writer.call_sync(|reply| WriteCommand::ClearExecutions { reply });
        }
        self.clear_executions_in_memory()
    }

    pub(crate) async fn clear_executions_async(&self) -> Result<()> {
        if let Some(writer) = &self.writer {
            return writer
                .call_async(|reply| WriteCommand::ClearExecutions { reply })
                .await;
        }
        self.clear_executions_in_memory()
    }

    fn clear_executions_in_memory(&self) -> Result<()> {
        let mut state = self.lock()?;
        state.hide_executions();
        let _ = self.updates.send(AuditUpdate::ExecutionsCleared);
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn snapshot(&self) -> AuditSnapshot {
        let state = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        AuditSnapshot {
            executions: state
                .execution_order
                .iter()
                .filter_map(|id| state.executions.get(id).cloned())
                .collect(),
            events: state.events.iter().cloned().collect(),
        }
    }

    pub(crate) fn subscribe_with_snapshot(
        &self,
    ) -> (broadcast::Receiver<AuditUpdate>, AuditSnapshot) {
        let state = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let receiver = self.updates.subscribe();
        let snapshot = AuditSnapshot {
            executions: state
                .execution_order
                .iter()
                .filter_map(|id| state.executions.get(id).map(preview_record))
                .collect(),
            events: state.events.iter().cloned().collect(),
        };
        (receiver, snapshot)
    }

    #[cfg(test)]
    fn flush_writer_sync(&self) -> Result<()> {
        if let Some(writer) = &self.writer {
            writer.call_sync(|reply| WriteCommand::Flush { reply })?;
        }
        Ok(())
    }

    async fn flush_writer_async(&self) -> Result<()> {
        if let Some(writer) = &self.writer {
            writer
                .call_async(|reply| WriteCommand::Flush { reply })
                .await?;
        }
        Ok(())
    }

    #[cfg(test)]
    fn resolve_disk_receipt_by_id_sync(
        &self,
        path: &Path,
        id: ExecutionId,
    ) -> Result<ExecutionRecord> {
        let execution = read_execution_by_id_from_disk(path, id)?
            .context("persisted execution receipt is missing")?;
        self.reconcile_disk_running_sync(path, execution)
    }

    #[cfg(test)]
    fn resolve_disk_receipt_by_request_id_sync(
        &self,
        path: &Path,
        request_id: &str,
    ) -> Result<Option<ExecutionRecord>> {
        let Some(execution) = read_execution_by_request_id_from_disk(path, request_id)? else {
            return Ok(None);
        };
        Ok(Some(self.reconcile_disk_running_sync(path, execution)?))
    }

    #[cfg(test)]
    fn reconcile_disk_running_sync(
        &self,
        path: &Path,
        mut execution: ExecutionRecord,
    ) -> Result<ExecutionRecord> {
        if execution.status != ExecutionStatus::Running {
            return Ok(execution);
        }
        if let Some(live) = self.lock()?.full_execution_in_memory(execution.id) {
            return Ok(live);
        }
        // Flush any concurrent completion (including one that just finished while hidden) and
        // re-check disk once before assuming this Running record came from a prior crashed process.
        self.flush_writer_sync()?;
        if let Some(fresh) = read_execution_by_id_from_disk(path, execution.id)?
            && fresh.status != ExecutionStatus::Running
        {
            return Ok(fresh);
        }
        if let Some(live) = self.lock()?.full_execution_in_memory(execution.id) {
            return Ok(live);
        }
        execution.status = ExecutionStatus::Interrupted;
        Ok(execution)
    }

    async fn resolve_disk_receipt_by_id_async(
        &self,
        path: PathBuf,
        id: ExecutionId,
    ) -> Result<ExecutionRecord> {
        let scan_path = path.clone();
        let execution =
            tokio::task::spawn_blocking(move || read_execution_by_id_from_disk(&scan_path, id))
                .await
                .context("audit receipt lookup task failed")??
                .context("persisted execution receipt is missing")?;
        self.reconcile_disk_running_async(path, execution).await
    }

    async fn resolve_disk_receipt_by_request_id_async(
        &self,
        path: PathBuf,
        request_id: String,
    ) -> Result<Option<ExecutionRecord>> {
        let scan_path = path.clone();
        let found = tokio::task::spawn_blocking(move || {
            read_execution_by_request_id_from_disk(&scan_path, &request_id)
        })
        .await
        .context("audit receipt scan task failed")??;
        let Some(execution) = found else {
            return Ok(None);
        };
        Ok(Some(
            self.reconcile_disk_running_async(path, execution).await?,
        ))
    }

    async fn reconcile_disk_running_async(
        &self,
        path: PathBuf,
        mut execution: ExecutionRecord,
    ) -> Result<ExecutionRecord> {
        if execution.status != ExecutionStatus::Running {
            return Ok(execution);
        }
        if let Some(live) = self.lock()?.full_execution_in_memory(execution.id) {
            return Ok(live);
        }
        self.flush_writer_async().await?;
        let scan_id = execution.id;
        let fresh =
            tokio::task::spawn_blocking(move || read_execution_by_id_from_disk(&path, scan_id))
                .await
                .context("audit receipt recheck task failed")??;
        if let Some(fresh) = fresh
            && fresh.status != ExecutionStatus::Running
        {
            return Ok(fresh);
        }
        if let Some(live) = self.lock()?.full_execution_in_memory(execution.id) {
            return Ok(live);
        }
        execution.status = ExecutionStatus::Interrupted;
        Ok(execution)
    }

    fn lock(&self) -> Result<MutexGuard<'_, State>> {
        lock_state(&self.inner)
    }
}

/// Called directly on the `AuditWriter` thread (so no concurrent writer mutations can race).
fn resolve_disk_receipt_by_id_direct(
    inner: &Mutex<State>,
    path: &Path,
    id: ExecutionId,
) -> Result<ExecutionRecord> {
    let mut execution = read_execution_by_id_from_disk(path, id)?
        .context("persisted execution receipt is missing")?;
    if execution.status == ExecutionStatus::Running {
        if let Some(live) = lock_state(inner)?.full_execution_in_memory(id) {
            return Ok(live);
        }
        execution.status = ExecutionStatus::Interrupted;
    }
    Ok(execution)
}

/// Called directly on the `AuditWriter` thread (so no concurrent writer mutations can race).
fn resolve_disk_receipt_by_request_id_direct(
    inner: &Mutex<State>,
    path: &Path,
    request_id: &str,
) -> Result<Option<ExecutionRecord>> {
    let Some(mut execution) = read_execution_by_request_id_from_disk(path, request_id)? else {
        return Ok(None);
    };
    if execution.status == ExecutionStatus::Running {
        if let Some(live) = lock_state(inner)?.full_execution_in_memory(execution.id) {
            return Ok(Some(live));
        }
        execution.status = ExecutionStatus::Interrupted;
    }
    Ok(Some(execution))
}

impl State {
    fn execution(&self, id: ExecutionId) -> Option<&ExecutionRecord> {
        self.executions
            .get(&id)
            .or_else(|| self.hidden_executions.get(&id))
    }

    fn full_execution_in_memory(&self, id: ExecutionId) -> Option<ExecutionRecord> {
        let execution = self.execution(id)?;
        if !execution.output_preview {
            return Some(execution.clone());
        }
        let output = self
            .recent_full_outputs
            .iter()
            .rev()
            .find(|entry| entry.execution_id == id)?;
        let mut full = execution.clone();
        full.stdout = output.stdout.clone();
        full.stderr = output.stderr.clone();
        full.stdout_truncated = output.stdout_truncated;
        full.stderr_truncated = output.stderr_truncated;
        full.output_preview = false;
        Some(full)
    }

    fn lookup_receipt_in_memory(&self, request_id: &str) -> ReceiptLookup {
        let Some(&id) = self.receipts.get(request_id) else {
            if self.receipts_evicted {
                return match self.path.as_ref() {
                    Some(path) => ReceiptLookup::DiskByRequestId { path: path.clone() },
                    None => ReceiptLookup::MissingBackingStore,
                };
            }
            return ReceiptLookup::NotFound;
        };
        if let Some(full) = self.full_execution_in_memory(id) {
            return ReceiptLookup::Hit(full);
        }
        // Eviction affects the viewer, never idempotency. A missing/unreadable receipt is an
        // error, not permission to dispatch the command again.
        match self.path.as_ref() {
            Some(path) => ReceiptLookup::DiskById {
                path: path.clone(),
                id,
            },
            None => ReceiptLookup::MissingBackingStore,
        }
    }

    fn lookup_output_in_memory(&self, id: ExecutionId) -> OutputLookup {
        if let Some(output) = self
            .recent_full_outputs
            .iter()
            .rev()
            .find(|entry| entry.execution_id == id)
        {
            return OutputLookup::Hit(output.clone());
        }
        if let Some(execution) = self.execution(id)
            && !execution.output_preview
        {
            return OutputLookup::Hit(ExecutionOutput {
                execution_id: id,
                stdout: execution.stdout.clone(),
                stderr: execution.stderr.clone(),
                stdout_truncated: execution.stdout_truncated,
                stderr_truncated: execution.stderr_truncated,
            });
        }
        match self.path.as_ref() {
            Some(path) => OutputLookup::DiskById {
                path: path.clone(),
                id,
            },
            None => OutputLookup::NotFound,
        }
    }

    fn remember(&mut self, execution: ExecutionRecord) {
        if let Some(request_id) = &execution.request_id {
            let is_new = !self.receipts.contains_key(request_id);
            self.receipts.insert(request_id.clone(), execution.id);
            if is_new {
                self.receipt_order.push_back(request_id.clone());
                if self.path.is_some() {
                    while self.receipts.len() > self.max_receipts_in_memory {
                        let Some(oldest_key) = self.receipt_order.pop_front() else {
                            break;
                        };
                        self.receipts.remove(&oldest_key);
                        self.receipts_evicted = true;
                    }
                }
            }
        }
        let stored = if self.path.is_some() && execution.status != ExecutionStatus::Running {
            let preview = preview_record(&execution);
            if preview.output_preview {
                self.recent_full_outputs
                    .retain(|entry| entry.execution_id != execution.id);
                self.recent_full_outputs.push_back(ExecutionOutput {
                    execution_id: execution.id,
                    stdout: execution.stdout,
                    stderr: execution.stderr,
                    stdout_truncated: execution.stdout_truncated,
                    stderr_truncated: execution.stderr_truncated,
                });
                trim_front(&mut self.recent_full_outputs, MAX_CACHED_FULL_OUTPUTS);
            }
            preview
        } else {
            execution
        };
        if self.hidden_executions.contains_key(&stored.id) {
            if stored.status == ExecutionStatus::Running {
                self.hidden_executions.insert(stored.id, stored);
            } else {
                self.hidden_executions.remove(&stored.id);
            }
        } else if let Some(existing) = self.executions.get_mut(&stored.id) {
            *existing = stored;
        } else {
            let id = stored.id;
            self.executions.insert(id, stored);
            self.execution_order.push_back(id);
            while self.execution_order.len() > MAX_EXECUTIONS_IN_MEMORY {
                let oldest_id = self
                    .execution_order
                    .pop_front()
                    .expect("non-empty execution list");
                if let Some(oldest) = self.executions.remove(&oldest_id)
                    && oldest.status == ExecutionStatus::Running
                {
                    self.hidden_executions.insert(oldest.id, oldest);
                }
            }
        }
    }

    fn hide_executions(&mut self) {
        for id in self.execution_order.drain(..) {
            if let Some(execution) = self.executions.remove(&id)
                && execution.status == ExecutionStatus::Running
            {
                self.hidden_executions.insert(execution.id, execution);
            }
        }
        self.events.clear();
    }
}

impl Default for State {
    fn default() -> Self {
        Self {
            path: None,
            execution_order: VecDeque::new(),
            executions: HashMap::new(),
            receipts: HashMap::new(),
            receipt_order: VecDeque::new(),
            receipts_evicted: false,
            max_receipts_in_memory: MAX_RECEIPTS_IN_MEMORY,
            recent_full_outputs: VecDeque::new(),
            events: VecDeque::new(),
            hidden_executions: HashMap::new(),
            next_sequence: 1,
        }
    }
}

fn read_execution_by_id_from_disk(path: &Path, id: ExecutionId) -> Result<Option<ExecutionRecord>> {
    let mut latest = None;
    for line in BufReader::new(File::open(path)?).lines() {
        let line = line?;
        if let Ok(PersistedRecord::Execution(execution)) = serde_json::from_str(&line)
            && execution.id == id
        {
            latest = Some(execution);
        }
    }
    Ok(latest)
}

fn read_execution_by_request_id_from_disk(
    path: &Path,
    request_id: &str,
) -> Result<Option<ExecutionRecord>> {
    let mut latest = None;
    for line in BufReader::new(File::open(path)?).lines() {
        let line = line?;
        if let Ok(PersistedRecord::Execution(execution)) = serde_json::from_str(&line)
            && execution.request_id.as_deref() == Some(request_id)
        {
            latest = Some(execution);
        }
    }
    Ok(latest)
}

fn read_output_by_id_from_disk(path: &Path, id: ExecutionId) -> Result<Option<ExecutionOutput>> {
    Ok(
        read_execution_by_id_from_disk(path, id)?.map(|execution| ExecutionOutput {
            execution_id: id,
            stdout: execution.stdout,
            stderr: execution.stderr,
            stdout_truncated: execution.stdout_truncated,
            stderr_truncated: execution.stderr_truncated,
        }),
    )
}

fn truncate_utf8_preview(value: &str, max_bytes: usize) -> (String, bool) {
    if value.len() <= max_bytes {
        return (value.to_owned(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    (value[..end].to_owned(), true)
}

pub(crate) fn preview_record(record: &ExecutionRecord) -> ExecutionRecord {
    let (stdout, stdout_clipped) = truncate_utf8_preview(&record.stdout, VIEWER_PREVIEW_BYTES);
    let (stderr, stderr_clipped) = truncate_utf8_preview(&record.stderr, VIEWER_PREVIEW_BYTES);
    ExecutionRecord {
        stdout,
        stderr,
        output_preview: record.output_preview || stdout_clipped || stderr_clipped,
        ..record.clone()
    }
}

fn load(path: &Path, max_receipts_in_memory: usize) -> Result<State> {
    let mut state = State {
        path: Some(path.to_path_buf()),
        max_receipts_in_memory,
        ..State::default()
    };
    if !path.exists() {
        return Ok(state);
    }
    let file =
        File::open(path).with_context(|| format!("failed to read audit log {}", path.display()))?;
    for (index, line) in BufReader::new(file).lines().enumerate() {
        let line = line.with_context(|| format!("failed to read audit log {}", path.display()))?;
        let record = match serde_json::from_str::<PersistedRecord>(&line) {
            Ok(record) => record,
            Err(parse_error) => {
                // Only allocate a generic Value on the rare error path (truncated tail or non-audit log line).
                let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
                    continue;
                };
                if value.get("record").is_none() {
                    continue;
                }
                return Err(parse_error).with_context(|| {
                    format!(
                        "failed to parse audit record at {}:{}",
                        path.display(),
                        index + 1
                    )
                });
            }
        };
        match record {
            PersistedRecord::Execution(execution) => state.remember(execution),
            PersistedRecord::Event(event) => {
                state.next_sequence = state.next_sequence.max(event.sequence + 1);
                if state.executions.contains_key(&event.execution_id) {
                    state.events.push_back(event);
                    trim_front(&mut state.events, MAX_EVENTS_IN_MEMORY);
                }
            }
            PersistedRecord::ExecutionsCleared => state.hide_executions(),
        }
    }
    state.hidden_executions.clear();
    for execution in state.executions.values_mut() {
        if execution.status == ExecutionStatus::Running {
            execution.status = ExecutionStatus::Interrupted;
        }
        execution.process_events = 0;
        execution.file_events = 0;
        execution.network_events = 0;
    }
    for event in &state.events {
        if let Some(execution) = state.executions.get_mut(&event.execution_id) {
            event.data.increment_count(execution);
        }
    }
    Ok(state)
}

fn trim_front<T>(items: &mut VecDeque<T>, limit: usize) {
    while items.len() > limit {
        items.pop_front();
    }
}

fn unix_time_ms() -> Result<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .context("system clock is before the Unix epoch")?
        .as_millis()
        .try_into()
        .context("current timestamp does not fit in u64")
}

fn redact_command(command: &str) -> String {
    const MAX_COMMAND_CHARS: usize = 8_192;
    let Ok(arguments) = shell_words::split(command) else {
        return "[unparseable command omitted]".to_owned();
    };
    let redacted = redact_arguments(&arguments);
    let display = if redacted == arguments {
        command.to_owned()
    } else {
        // shell-words is an argv parser, not a Bash parser. Never present its reconstructed
        // preview as the original executable script; quoted/compound syntax may differ.
        format!(
            "[redacted preview; not executable]\n{}",
            shell_words::join(redacted)
        )
    };
    if display.chars().count() <= MAX_COMMAND_CHARS {
        return display;
    }
    let marker = "\n[command truncated; not executable]";
    display
        .chars()
        .take(MAX_COMMAND_CHARS - marker.len())
        .collect::<String>()
        + marker
}

pub(super) fn redact_arguments(arguments: &[String]) -> Vec<String> {
    let mut output = Vec::with_capacity(arguments.len());
    let mut redact_next = 0_usize;
    for argument in arguments {
        if redact_next > 0 {
            output.push("[redacted]".to_owned());
            redact_next -= 1;
            continue;
        }
        let lowercase = argument.to_ascii_lowercase();
        if sensitive_flag(&lowercase) {
            output.push(argument.clone());
            redact_next = 1;
            continue;
        }
        if let Some((name, _)) = argument.split_once('=')
            && (sensitive_name(name) || sensitive_flag(&name.to_ascii_lowercase()))
        {
            output.push(format!("{name}=[redacted]"));
            continue;
        }
        if let Some(index) = lowercase
            .find("authorization:")
            .or_else(|| lowercase.find("cookie:"))
        {
            let end = index + argument[index..].find(':').unwrap_or(0) + 1;
            output.push(format!("{} [redacted]", &argument[..end]));
            if end == argument.len() {
                redact_next = 2;
            }
            continue;
        }
        output.push(argument.clone());
    }
    output
}

fn sensitive_flag(value: &str) -> bool {
    matches!(
        value,
        "--token"
            | "--access-token"
            | "--password"
            | "--passwd"
            | "--secret"
            | "--client-secret"
            | "--api-key"
            | "--authorization"
            | "--cookie"
            | "--credential"
            | "--private-key"
    )
}

fn sensitive_name(value: &str) -> bool {
    let value = value.to_ascii_lowercase().replace('-', "_");
    [
        "token",
        "password",
        "passwd",
        "secret",
        "api_key",
        "authorization",
        "cookie",
        "credential",
        "private_key",
    ]
    .iter()
    .any(|part| value.contains(part))
}
