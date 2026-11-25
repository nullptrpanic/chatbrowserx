import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  SandboxClient,
  type SandboxClientPort,
} from "../src/sandbox/sandbox-client";
import { SandboxToolExecutor } from "../src/sandbox/sandbox-tool-executor";
import {
  sandboxExecTool,
  sandboxReadTool,
  sandboxRuntime,
} from "../src/tools/sandbox/tool";
import { ToolDeclarationCatalog } from "../src/tools/register";
import { bindToolRuntime } from "../src/tools/registry";
import { ToolServiceResolver } from "../src/tools/service-resolver";
import {
  createSandboxToolService,
  sandboxService,
} from "../src/tools/sandbox/service";
import type { SandboxToolCall } from "../src/tools/sandbox/contract";

const execFileAsync = promisify(execFile);
const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const sandboxManifest = join(projectRoot, "sandbox", "Cargo.toml");
const sandboxBinary = join(
  projectRoot,
  "sandbox",
  "target",
  "debug",
  process.platform === "win32"
    ? "chatbrowserx-sandbox.exe"
    : "chatbrowserx-sandbox",
);
let currentStage = "initialize";

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function waitForPort(port: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const connected = await new Promise<boolean>((resolve) => {
      const socket = new Socket();
      socket.setTimeout(200);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => resolve(false));
      socket.connect(port, "127.0.0.1");
    });
    if (connected) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Sandbox server did not become ready.");
}

async function stopProcess(child: ChildProcess | null): Promise<void> {
  if (child === null || child.exitCode !== null || child.signalCode !== null)
    return;
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  );
  child.kill("SIGTERM");
  await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(resolve, 1_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
}

async function checkSandbox(mode: "direct" | "agora"): Promise<void> {
  currentStage = "create fixture";
  const temporaryHome = await mkdtemp(
    join(tmpdir(), "chatbrowserx-sandbox-check-"),
  );
  let sandbox: ChildProcess | null = null;
  try {
    const skillDirectory = join(
      temporaryHome,
      ".codex",
      "skills",
      "fixture-skill",
    );
    const scriptDirectory = join(skillDirectory, "scripts");
    const skillPath = join(skillDirectory, "SKILL.md");
    const scriptPath = join(scriptDirectory, "run.sh");
    await mkdir(scriptDirectory, { recursive: true });
    await writeFile(
      skillPath,
      "---\nname: fixture-skill\ndescription: Verifies the Sandbox integration boundary.\n---\n\nRun `bash scripts/run.sh`.\n",
      { mode: 0o600 },
    );
    await writeFile(
      scriptPath,
      "#!/usr/bin/env bash\nset -euo pipefail\nprintf fixture-ok\n",
      {
        mode: 0o700,
      },
    );
    await chmod(scriptPath, 0o700);

    const port = await availablePort();
    let webPort = await availablePort();
    while (webPort === port) webPort = await availablePort();
    const configPath = join(temporaryHome, "sandbox.json");
    await writeFile(
      configPath,
      JSON.stringify({
        address: `127.0.0.1:${String(port)}`,
        web_address: `127.0.0.1:${String(webPort)}`,
        secret: randomBytes(32).toString("hex"),
        log_file: join(temporaryHome, "sandbox.log"),
        timeout_seconds: 10,
        ...(mode === "agora" && {
          sandbox: {
            workspace: join(temporaryHome, "workspace"),
            log_file: "audit.jsonl",
            filesystem: {},
            tls: "off",
          },
        }),
      }),
      { mode: 0o600 },
    );

    currentStage = "issue token";
    const issued = await execFileAsync(sandboxBinary, [
      "key",
      "-c",
      configPath,
      "-g",
      "integration",
      "-e",
      "1",
    ]);
    const token = issued.stdout.trim();
    assert.ok(token.length > 0);

    currentStage = "start sandbox";
    sandbox = spawn(sandboxBinary, ["daemon", "-c", configPath], {
      env: { ...process.env, HOME: temporaryHome },
      stdio: "ignore",
    });
    await waitForPort(port);

    const settings = {
      get: async () => ({
        model: "gpt-5.6-terra",
        reasoningEffort: "medium" as const,
        systemPrompt: "",
        language: "en" as const,
        historyMessageLimit: 50,
        sandboxServer: `http://127.0.0.1:${String(port)}`,
      }),
    };
    const client = new SandboxClient(settings, {
      getSandboxToken: async () => token,
    });
    let catalogRequests = 0;
    let execRequests = 0;
    const countedClient: SandboxClientPort = {
      isConfigured: () => client.isConfigured(),
      configurationKey: () => client.configurationKey(),
      listSkills: (signal) => {
        catalogRequests += 1;
        return client.listSkills(signal);
      },
      execute: (request, signal) => {
        execRequests += 1;
        return client.execute(request, signal);
      },
      getExecution: (executionId, signal) =>
        client.getExecution(executionId, signal),
    };
    const executor = new SandboxToolExecutor(countedClient);
    const signal = new AbortController().signal;
    const toolCatalog = new ToolDeclarationCatalog();
    toolCatalog.register(sandboxReadTool, sandboxRuntime);
    toolCatalog.register(sandboxExecTool, sandboxRuntime);
    const services = new ToolServiceResolver();
    services.bind(sandboxService, createSandboxToolService(executor));
    const runtime = bindToolRuntime(toolCatalog.seal(), services);

    const privatePath = join(
      temporaryHome,
      ".agents",
      "skills",
      "private-skill",
      "SKILL.md",
    );
    const privateBody =
      "---\nname: private-skill\ndescription: >-\n  Only visible\n  inside Agora.\n---\nPrivate instructions.\n";
    const modifiedBody =
      "---\nname: fixture-skill\ndescription: Updated inside Agora.\n---\nUpdated instructions.\n";
    const original = await readFile(skillPath, "utf8");
    if (mode === "agora") {
      currentStage = "create and modify Skills inside Agora";
      const write = await client.execute(
        {
          command:
            'set -eu\nmkdir -p "$HOME/.agents/skills/private-skill"\nprintf %s "$PRIVATE_BODY" > "$PRIVATE_PATH"\nprintf %s "$UPDATED_BODY" > "$UPDATED_PATH"',
          env: {
            PRIVATE_BODY: privateBody,
            PRIVATE_PATH: privatePath,
            UPDATED_BODY: modifiedBody,
            UPDATED_PATH: skillPath,
          },
        },
        signal,
      );
      assert.notEqual(write.status, "running");
      if (write.status === "running")
        throw new Error("Unexpected running response");
      assert.equal(write.code, 0, write.stderr);
      assert.equal(await readFile(skillPath, "utf8"), original);
      await assert.rejects(readFile(privatePath), { code: "ENOENT" });
    }

    currentStage = "load Skill prompt";
    const toolContract = await runtime.contract({}, signal);
    assert.deepEqual(
      toolContract.definitions.map(({ name }) => name),
      ["sandbox.read", "sandbox.exec"],
    );
    assert.match(toolContract.systemPrompt, /fixture-skill/);
    if (mode === "agora") {
      assert.ok(toolContract.systemPrompt.includes(privatePath));
      assert.match(toolContract.systemPrompt, /Only visible inside Agora/);
      assert.match(toolContract.systemPrompt, /Updated inside Agora/);
      assert.ok(!toolContract.systemPrompt.includes("Private instructions."));
    }
    assert.equal(toolContract.systemPrompt.includes(skillPath), true);
    assert.equal(catalogRequests, 1);
    assert.equal(execRequests, 0);
    const nextContract = await runtime.contract({}, signal);
    assert.equal(nextContract.systemPrompt, toolContract.systemPrompt);
    assert.equal(catalogRequests, 1);

    currentStage = "read Skill";
    const readResult = JSON.parse(
      await executor.execute(
        toolContract.parse({
          callId: "call_read",
          name: "sandbox.read",
          argumentsJson: JSON.stringify({
            path: skillPath,
            startLine: 1,
            maxLines: 400,
          }),
        }) as SandboxToolCall,
        signal,
      ),
    ) as Record<string, unknown>;
    currentStage = `read Skill response (code=${String(readResult.code)})`;
    assert.equal(readResult.code, 0);
    assert.equal(readResult.truncated, false);
    assert.equal(
      readResult.content,
      mode === "agora" ? modifiedBody : original,
    );

    currentStage = "execute Skill";
    const execResult = JSON.parse(
      await executor.execute(
        toolContract.parse({
          callId: "call_exec",
          name: "sandbox.exec",
          argumentsJson: JSON.stringify({
            command: "bash scripts/run.sh",
            cwd: skillDirectory,
          }),
        }) as SandboxToolCall,
        signal,
      ),
    ) as Record<string, unknown>;
    assert.equal(execResult.code, 0);
    assert.equal(execResult.stdout, "fixture-ok");
    assert.equal(execResult.stderr, "");
    assert.equal(execResult.truncated, false);

    if (mode === "agora") {
      currentStage = "list and read Agora-only contents";
      const catalog = await client.listSkills(signal);
      assert.deepEqual(catalog, {
        entries: [
          {
            name: "fixture-skill",
            description: "Updated inside Agora.",
            path: skillPath,
          },
          {
            name: "private-skill",
            description: "Only visible inside Agora.",
            path: privatePath,
          },
        ],
        truncated: false,
      });
      const privateEntry = catalog.entries.find(
        (entry) => entry.name === "private-skill",
      );
      assert.ok(privateEntry);
      const read = await executor.execute(
        toolContract.parse({
          callId: "read_private_skill",
          name: "sandbox.read",
          argumentsJson: JSON.stringify({
            path: privateEntry.path,
            startLine: 1,
            maxLines: 400,
          }),
        }) as SandboxToolCall,
        signal,
      );
      assert.equal(JSON.parse(read).content, privateBody);
      currentStage = "delete a host-backed Skill inside Agora";
      const deleted = await client.execute(
        { command: 'rm "$SKILL_PATH"', env: { SKILL_PATH: skillPath } },
        signal,
      );
      assert.notEqual(deleted.status, "running");
      if (deleted.status === "running")
        throw new Error("Unexpected running response");
      assert.equal(deleted.code, 0);
      assert.deepEqual(
        (await client.listSkills(signal)).entries.map((entry) => entry.name),
        ["private-skill"],
      );
      assert.equal(await readFile(skillPath, "utf8"), original);
    }
  } finally {
    await stopProcess(sandbox);
    await rm(temporaryHome, { recursive: true, force: true });
  }
}

try {
  currentStage = "build sandbox";
  await execFileAsync("cargo", [
    "build",
    "--quiet",
    "--manifest-path",
    sandboxManifest,
  ]);
  await checkSandbox("direct");
  console.log("direct sandbox integration check passed");
  if (process.platform === "darwin") {
    await checkSandbox("agora");
    console.log("Agora sandbox integration check passed");
  }
} catch (error) {
  console.error(`sandbox integration check failed: ${currentStage}`);
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
