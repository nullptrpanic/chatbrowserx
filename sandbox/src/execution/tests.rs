use super::{DirectRuntime, ExecutionAttempt, ExecutionService, ShellCommand, ShellError};
use crate::audit::{AuditLog, ExecutionStatus};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

fn service(
    audit: AuditLog,
    timeout: Duration,
    stdout_limit: usize,
    stderr_limit: usize,
) -> ExecutionService {
    ExecutionService::new(
        Arc::new(DirectRuntime),
        audit,
        timeout,
        stdout_limit,
        stderr_limit,
    )
}

#[tokio::test]
async fn direct_execution_preserves_shell_behavior_and_records_completion() {
    let directory = tempfile::tempdir().unwrap();
    let audit = AuditLog::in_memory();
    let executor = service(audit.clone(), Duration::from_secs(2), 4096, 4096);
    let mut env = BTreeMap::new();
    env.insert("SANDBOX_TEST_VALUE".to_owned(), "present".to_owned());

    let output = executor
        .execute(ShellCommand {
            command: "printf '%s:%s' \"$PWD\" \"$SANDBOX_TEST_VALUE\"; printf error >&2".to_owned(),
            cwd: Some(directory.path().to_path_buf()),
            env,
        })
        .await
        .unwrap();

    assert_eq!(output.code, 0);
    assert_eq!(
        output.stdout,
        format!(
            "{}:present",
            directory.path().canonicalize().unwrap().display()
        )
    );
    assert_eq!(output.stderr, "error");
    let snapshot = audit.snapshot();
    assert_eq!(snapshot.executions.len(), 1);
    assert_eq!(snapshot.executions[0].status, ExecutionStatus::Succeeded);
    assert_eq!(snapshot.executions[0].exit_code, Some(0));
    assert_eq!(snapshot.executions[0].stdout, output.stdout);
    assert_eq!(snapshot.executions[0].stderr, output.stderr);
    let record = serde_json::to_value(&snapshot.executions[0]).unwrap();
    assert!(record["pid"].as_u64().is_some());
    assert_eq!(record["ppid"], serde_json::json!(std::process::id()));
}

#[tokio::test]
async fn concurrent_duplicate_execution_ids_dispatch_only_once() {
    let directory = tempfile::tempdir().unwrap();
    let marker = directory.path().join("marker");
    let audit = AuditLog::in_memory();
    let executor = service(audit.clone(), Duration::from_secs(2), 4096, 4096);
    let command = ShellCommand::new(format!("printf x >> '{}'; sleep 0.1", marker.display()));
    let first_executor = executor.clone();
    let first_command = command.clone();
    let first = tokio::spawn(async move {
        first_executor
            .execute_once(first_command, Some("sandboxExecution_concurrent"))
            .await
    });
    tokio::time::sleep(Duration::from_millis(20)).await;

    let duplicate = executor
        .execute_once(command, Some("sandboxExecution_concurrent"))
        .await
        .unwrap();
    let original = first.await.unwrap().unwrap();

    assert!(matches!(duplicate, ExecutionAttempt::Existing(_)));
    assert!(matches!(original, ExecutionAttempt::Completed(_)));
    assert_eq!(std::fs::read_to_string(marker).unwrap(), "x");
    assert_eq!(audit.snapshot().executions.len(), 1);
}

#[tokio::test]
async fn records_timeout_and_output_limit_terminal_states() {
    let timeout_audit = AuditLog::in_memory();
    let timeout = service(timeout_audit.clone(), Duration::from_millis(30), 4096, 4096);
    let error = timeout
        .execute(ShellCommand::new("sleep 10"))
        .await
        .unwrap_err();
    assert!(matches!(error, ShellError::Timeout));
    assert_eq!(
        timeout_audit.snapshot().executions[0].status,
        ExecutionStatus::TimedOut
    );

    let output_audit = AuditLog::in_memory();
    let output = service(output_audit.clone(), Duration::from_secs(2), 4, 4096);
    let error = output
        .execute(ShellCommand::new("printf 12345"))
        .await
        .unwrap_err();
    assert!(matches!(error, ShellError::OutputLimit));
    assert_eq!(
        output_audit.snapshot().executions[0].status,
        ExecutionStatus::OutputLimit
    );
}

#[tokio::test]
async fn deadline_includes_output_pipes_inherited_by_background_children() {
    let audit = AuditLog::in_memory();
    // Leave room for the real login shell to initialize; the inherited pipe still outlives
    // the deadline by several seconds, so a wait-only timeout cannot pass this regression.
    let executor = service(audit.clone(), Duration::from_secs(2), 4096, 4096);
    let started = std::time::Instant::now();
    let result = executor
        .execute(ShellCommand::new("printf before-timeout; /bin/sleep 8 &"))
        .await;
    assert!(matches!(result, Err(ShellError::Timeout)));
    assert!(started.elapsed() < Duration::from_secs(4));
    let record = &audit.snapshot().executions[0];
    assert_eq!(record.status, ExecutionStatus::TimedOut);
    assert_eq!(record.stdout, "before-timeout");
}

#[cfg(unix)]
#[tokio::test]
async fn timeout_kills_background_process_group_after_shell_exits() {
    let directory = tempfile::tempdir().unwrap();
    let pid_file = directory.path().join("bg.pid");
    let audit = AuditLog::in_memory();
    let executor = service(audit, Duration::from_millis(400), 4096, 4096);
    let command = format!("/bin/sleep 20 & echo $! > '{}'", pid_file.display());

    let result = executor.execute(ShellCommand::new(command)).await;
    assert!(matches!(result, Err(ShellError::Timeout)));

    let bg_pid: i32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    // Give the OS kernel a brief moment to complete SIGKILL delivery.
    tokio::time::sleep(Duration::from_millis(50)).await;
    let alive = unsafe { libc::kill(bg_pid, 0) == 0 };
    assert!(
        !alive,
        "background child process {bg_pid} must be killed when execution times out"
    );
}

#[tokio::test]
async fn deadline_includes_runtime_startup() {
    struct SlowRuntime;
    #[async_trait::async_trait]
    impl super::ShellRuntime for SlowRuntime {
        async fn spawn_skill_scan(&self) -> anyhow::Result<Box<dyn super::RunningCommand>> {
            unreachable!()
        }

        async fn spawn(
            &self,
            _command: ShellCommand,
            _context: super::RuntimeContext,
        ) -> anyhow::Result<Box<dyn super::RunningCommand>> {
            tokio::time::sleep(Duration::from_millis(300)).await;
            anyhow::bail!("startup did not finish")
        }
    }
    let audit = AuditLog::in_memory();
    let executor = ExecutionService::new(
        Arc::new(SlowRuntime),
        audit.clone(),
        Duration::from_millis(30),
        4096,
        4096,
    );
    assert!(matches!(
        executor.execute(ShellCommand::new("true")).await,
        Err(ShellError::Timeout)
    ));
    assert_eq!(
        audit.snapshot().executions[0].status,
        ExecutionStatus::TimedOut
    );
}

#[tokio::test]
async fn records_non_zero_exit_as_a_completed_failed_command() {
    let audit = AuditLog::in_memory();
    let executor = service(audit.clone(), Duration::from_secs(2), 4096, 4096);

    let output = executor
        .execute(ShellCommand::new("printf nope >&2; exit 7"))
        .await
        .unwrap();

    assert_eq!(output.code, 7);
    assert_eq!(output.stderr, "nope");
    assert_eq!(
        audit.snapshot().executions[0].status,
        ExecutionStatus::Failed
    );
    assert_eq!(audit.snapshot().executions[0].stderr, "nope");
}

#[tokio::test]
async fn direct_execution_closes_stdin_so_stdin_readers_do_not_hang() {
    let audit = AuditLog::in_memory();
    let executor = service(audit, Duration::from_secs(2), 4096, 4096);

    let output = executor.execute(ShellCommand::new("cat")).await.unwrap();

    assert_eq!(output.code, 0);
    assert_eq!(output.stdout, "");
    assert_eq!(output.stderr, "");
}

#[tokio::test]
async fn list_skills_terminates_worker_when_timed_out() {
    use std::sync::atomic::{AtomicBool, Ordering};

    struct HangingWorker {
        terminated: Arc<AtomicBool>,
        stdout: Option<super::BoxReader>,
    }

    #[async_trait::async_trait]
    impl super::RunningCommand for HangingWorker {
        fn pid(&self) -> Option<u32> {
            None
        }

        fn take_stdout(&mut self) -> Option<super::BoxReader> {
            self.stdout.take()
        }

        fn take_stderr(&mut self) -> Option<super::BoxReader> {
            None
        }

        async fn wait(&mut self) -> anyhow::Result<super::RuntimeExit> {
            tokio::time::sleep(Duration::from_secs(10)).await;
            Ok(super::RuntimeExit { code: 0 })
        }

        async fn terminate(&mut self) -> anyhow::Result<()> {
            self.terminated.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    struct HangingSkillRuntime {
        terminated: Arc<AtomicBool>,
    }

    #[async_trait::async_trait]
    impl super::ShellRuntime for HangingSkillRuntime {
        async fn spawn_skill_scan(&self) -> anyhow::Result<Box<dyn super::RunningCommand>> {
            let (_writer, reader) = tokio::io::duplex(64);
            Ok(Box::new(HangingWorker {
                terminated: Arc::clone(&self.terminated),
                stdout: Some(Box::pin(reader)),
            }))
        }

        async fn spawn(
            &self,
            _command: ShellCommand,
            _context: super::RuntimeContext,
        ) -> anyhow::Result<Box<dyn super::RunningCommand>> {
            unreachable!()
        }
    }

    let terminated = Arc::new(AtomicBool::new(false));
    let executor = ExecutionService::new(
        Arc::new(HangingSkillRuntime {
            terminated: Arc::clone(&terminated),
        }),
        AuditLog::in_memory(),
        Duration::from_millis(30),
        4096,
        4096,
    );

    assert!(executor.list_skills().await.is_err());
    assert!(
        terminated.load(Ordering::SeqCst),
        "timed-out skill scanner worker must be terminated"
    );
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn agora_runtime_executes_and_records_detailed_events() {
    let directory = tempfile::tempdir().unwrap();
    let audit = AuditLog::in_memory();
    let runtime = super::AgoraRuntime::new_for_test(directory.path()).unwrap();
    let executor = ExecutionService::new(
        Arc::new(runtime),
        audit.clone(),
        Duration::from_secs(20),
        4096,
        4096,
    );

    let output = executor
        .execute(ShellCommand::new("/usr/bin/printf sandbox-ready"))
        .await
        .unwrap();

    assert_eq!(output.code, 0);
    assert_eq!(output.stdout, "sandbox-ready");
    let snapshot = audit.snapshot();
    assert_eq!(snapshot.executions[0].status, ExecutionStatus::Succeeded);
    let boundary = snapshot.executions[0]
        .user_command_started_at_ms
        .expect("Agora should record the user-command boundary");
    assert!(snapshot.events.iter().any(|event| {
        event.timestamp_ms >= boundary
            && matches!(
                &event.data,
                crate::audit::AuditEventData::Process { executable, .. }
                    if executable == "/usr/bin/printf"
            )
    }));
    assert!(
        !serde_json::to_string(&snapshot.events)
            .unwrap()
            .contains("chatbrowserx-user-command-")
    );
    assert!(snapshot.executions[0].process_events > 0);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn agora_runtime_preserves_encrypted_io_across_launchers() {
    let cases = [
        (
            "direct redirection",
            "/usr/bin/printf direct-ready > direct.txt; /bin/cat direct.txt",
            "direct-ready",
        ),
        (
            "consecutive exec redirection",
            "/usr/bin/env /usr/bin/env /usr/bin/printf launch-ready > launch.txt; /bin/cat launch.txt",
            "launch-ready",
        ),
        (
            "launcher append",
            "/usr/bin/printf first > append.txt; /usr/bin/env /usr/bin/printf second >> append.txt; /bin/cat append.txt",
            "firstsecond",
        ),
        (
            "Python launcher heredoc",
            "/usr/bin/python3 - <<'PY'\nprint('python-ready')\nPY",
            "python-ready\n",
        ),
        (
            "Python launcher redirected output",
            "/usr/bin/python3 - <<'PY' > python.txt\nprint('python-file')\nPY\n/bin/cat python.txt",
            "python-file\n",
        ),
        (
            "JSON read after redirection",
            "/usr/bin/printf '{\"ok\":true}' > payload.json\n/usr/bin/python3 - <<'PY'\nimport json\nprint(json.load(open('payload.json'))['ok'])\nPY",
            "True\n",
        ),
    ];
    let mut failures = Vec::new();
    for (name, command, expected) in cases {
        let directory = tempfile::tempdir().unwrap();
        let config_path = directory.path().join("sandbox.json");
        std::fs::write(
            &config_path,
            serde_json::to_vec(&serde_json::json!({
                "address": "127.0.0.1:43129",
                "web_address": "127.0.0.1:43130",
                "secret": "0123456789abcdef0123456789abcdef",
                "log_file": "sandbox.log",
                "timeout_seconds": 20,
                "sandbox": {
                    "workspace": "workspace",
                    "log_file": "audit.jsonl",
                    "filesystem": {
                        "local": { "encrypt": "encrypted", "key": "test-only-key" }
                    },
                    "tls": "off"
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let config = crate::config::Config::load(&config_path).unwrap();
        let runtime = super::AgoraRuntime::new(config.sandbox().unwrap()).unwrap();
        let executor = ExecutionService::new(
            Arc::new(runtime),
            AuditLog::in_memory(),
            Duration::from_secs(20),
            4096,
            4096,
        );
        let output = executor
            .execute(ShellCommand {
                command: format!("set -euo pipefail\n{command}"),
                cwd: Some(directory.path().to_path_buf()),
                env: BTreeMap::new(),
            })
            .await
            .unwrap_or_else(|error| panic!("{name}: {error:?}"));
        if output.code != 0 || output.stdout != expected || !output.stderr.is_empty() {
            failures.push(format!(
                "{name}: code={}, stdout={:?}, stderr={:?}, expected={expected:?}",
                output.code, output.stdout, output.stderr
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn agora_runtime_restricted_mode_passes_through_security_and_audits_exec() {
    let directory = tempfile::tempdir().unwrap();
    let config_path = directory.path().join("sandbox.json");
    std::fs::write(
        &config_path,
        serde_json::to_vec(&serde_json::json!({
            "address": "127.0.0.1:43129",
            "web_address": "127.0.0.1:43130",
            "secret": "0123456789abcdef0123456789abcdef",
            "log_file": "sandbox.log",
            "timeout_seconds": 20,
            "sandbox": {
                "workspace": "workspace",
                "log_file": "audit.jsonl",
                "execution": {
                    "mode": "restricted",
                    "bypass": []
                },
                "filesystem": {
                    "local": { "encrypt": "plain" }
                },
                "tls": "off"
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let config = crate::config::Config::load(&config_path).unwrap();
    let audit = AuditLog::in_memory();
    let runtime = super::AgoraRuntime::new(config.sandbox().unwrap()).unwrap();
    let executor = ExecutionService::new(
        Arc::new(runtime),
        audit.clone(),
        Duration::from_secs(20),
        16 * 1024,
        16 * 1024,
    );

    let output = executor
        .execute(ShellCommand::new("/usr/bin/security help"))
        .await
        .unwrap();

    assert_eq!(output.code, 0, "stderr={}", output.stderr);
    assert!(
        !directory
            .path()
            .join("workspace/fs/usr/bin/security")
            .exists(),
        "restricted mode must pass through /usr/bin/security without copying into overlay"
    );
    let snapshot = audit.snapshot();
    assert!(snapshot.events.iter().any(|event| {
        matches!(
            &event.data,
            crate::audit::AuditEventData::Process { executable, .. }
                if executable == "/usr/bin/security"
        )
    }));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn agora_runtime_rejects_spawn_when_execution_bypass_symlink_changes() {
    let directory = tempfile::tempdir().unwrap();
    let bin_dir = directory.path().join("bin");
    let target_a = bin_dir.join("target-a");
    let target_b = bin_dir.join("target-b");
    let tool_link = bin_dir.join("tool");
    std::fs::create_dir_all(&bin_dir).unwrap();
    std::fs::write(&target_a, b"#!/bin/sh\nexit 0\n").unwrap();
    std::fs::write(&target_b, b"#!/bin/sh\nexit 0\n").unwrap();
    std::os::unix::fs::symlink(&target_a, &tool_link).unwrap();
    let config_path = directory.path().join("sandbox.json");
    std::fs::write(
        &config_path,
        serde_json::to_vec(&serde_json::json!({
            "address": "127.0.0.1:43129",
            "web_address": "127.0.0.1:43130",
            "secret": "0123456789abcdef0123456789abcdef",
            "log_file": "sandbox.log",
            "timeout_seconds": 20,
            "sandbox": {
                "workspace": "workspace",
                "log_file": "audit.jsonl",
                "execution": {
                    "mode": "strict",
                    "bypass": [tool_link]
                },
                "filesystem": {
                    "local": { "encrypt": "plain" }
                },
                "tls": "off"
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let config = crate::config::Config::load(&config_path).unwrap();
    let runtime = super::AgoraRuntime::new(config.sandbox().unwrap()).unwrap();
    let executor = ExecutionService::new(
        Arc::new(runtime),
        AuditLog::in_memory(),
        Duration::from_secs(20),
        4096,
        4096,
    );

    std::fs::remove_file(&tool_link).unwrap();
    std::os::unix::fs::symlink(&target_b, &tool_link).unwrap();

    let error = executor
        .execute(ShellCommand::new("/usr/bin/true"))
        .await
        .expect_err("spawn must fail closed after bypass symlink retarget");
    let ShellError::Execute(cause) = error else {
        panic!("expected ShellError::Execute, got {error:?}");
    };
    assert!(
        format!("{cause:#}")
            .contains("execution bypass targets changed since sandbox configuration was loaded"),
        "unexpected spawn error: {cause:#}"
    );
}
