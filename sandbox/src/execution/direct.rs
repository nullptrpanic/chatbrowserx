use super::{BoxReader, RunningCommand, RuntimeContext, RuntimeExit, ShellCommand, ShellRuntime};
use anyhow::{Context, Result};
use async_trait::async_trait;
use std::process::Stdio;
use tokio::process::{Child, Command};

pub(crate) struct DirectRuntime;

#[async_trait]
impl ShellRuntime for DirectRuntime {
    async fn spawn_skill_scan(&self) -> Result<Box<dyn RunningCommand>> {
        let mut command = Command::new(std::env::current_exe()?);
        command
            .arg("scan-skills")
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(unix)]
        command.process_group(0);
        let child = command.spawn()?;
        Ok(Box::new(DirectCommand {
            pid: child.id(),
            child,
            exited: false,
        }))
    }

    async fn spawn(
        &self,
        request: ShellCommand,
        _context: RuntimeContext,
    ) -> Result<Box<dyn RunningCommand>> {
        let mut command = Command::new("/bin/bash");
        command
            .args(["-lc", &request.command])
            .envs(request.env)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        command.process_group(0);
        if let Some(cwd) = request.cwd {
            command.current_dir(cwd);
        }
        let child = command.spawn().context("failed to spawn /bin/bash")?;
        let pid = child.id();
        Ok(Box::new(DirectCommand {
            child,
            pid,
            exited: false,
        }))
    }
}

struct DirectCommand {
    child: Child,
    pid: Option<u32>,
    exited: bool,
}

#[cfg(unix)]
fn kill_process_group(process_id: u32) {
    if let Ok(pgid) = i32::try_from(process_id)
        && pgid > 0
    {
        unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        }
    }
}

impl Drop for DirectCommand {
    fn drop(&mut self) {
        if !self.exited {
            #[cfg(unix)]
            if let Some(process_id) = self.pid.take() {
                kill_process_group(process_id);
            }
        }
    }
}

#[async_trait]
impl RunningCommand for DirectCommand {
    fn pid(&self) -> Option<u32> {
        self.pid
    }

    fn take_stdout(&mut self) -> Option<BoxReader> {
        self.child
            .stdout
            .take()
            .map(|stdout| Box::pin(stdout) as BoxReader)
    }

    fn take_stderr(&mut self) -> Option<BoxReader> {
        self.child
            .stderr
            .take()
            .map(|stderr| Box::pin(stderr) as BoxReader)
    }

    async fn wait(&mut self) -> Result<RuntimeExit> {
        let status = self
            .child
            .wait()
            .await
            .context("failed to wait for command")?;
        self.exited = true;
        Ok(RuntimeExit {
            code: status.code().unwrap_or(1),
        })
    }

    async fn terminate(&mut self) -> Result<()> {
        // Always signal the process group on explicit termination (timeout/output-limit/failure),
        // even if `/bin/bash` already exited while background children still hold open pipes.
        #[cfg(unix)]
        if let Some(process_id) = self.pid.take() {
            kill_process_group(process_id);
        }
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
        self.exited = true;
        Ok(())
    }
}
