import { describe, expect, it, vi } from 'vitest';
import type { SandboxSkillCatalog } from '../../../src/sandbox/sandbox-client';
import type { SandboxExecutionPort } from '../../../src/sandbox/sandbox-tool-executor';
import { ToolServiceResolver } from '../../../src/tools/service-resolver';
import { loadSandboxSkillPrompt } from '../../../src/tools/sandbox/skill-loader';
import { createSandboxToolService, sandboxService } from '../../../src/tools/sandbox/service';
import { bindToolRuntime } from '../../../src/tools/registry';
import { sandboxExecTool, sandboxReadTool, sandboxRuntime } from '../../../src/tools/sandbox/tool';

function discoveryServices(listSkills: SandboxExecutionPort['listSkills']) {
  const services = new ToolServiceResolver();
  services.bind(
    sandboxService,
    createSandboxToolService({
      async configurationKey() {
        return this;
      },
      listSkills,
      execute: vi.fn(),
      recover: vi.fn(),
    }),
  );
  return services;
}

function discoveryOutput(description: string): SandboxSkillCatalog {
  return {
    entries: [{ name: 'example', description, path: '/home/test/.codex/skills/example/SKILL.md' }],
    truncated: false,
  };
}

describe('Sandbox Skill loader', () => {
  it('does not scan an idle Sandbox and refreshes an expired catalog only when used', async () => {
    vi.useFakeTimers();
    const listSkills = vi.fn<SandboxExecutionPort['listSkills']>(async () =>
      discoveryOutput('first'),
    );
    const runtime = bindToolRuntime(
      [{ declaration: sandboxReadTool, runtime: sandboxRuntime }],
      discoveryServices(listSkills),
    );
    try {
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(listSkills).not.toHaveBeenCalled();
      expect((await runtime.contract({})).systemPrompt).toContain('first');
      listSkills.mockResolvedValue(discoveryOutput('updated'));
      await vi.advanceTimersByTimeAsync(599_999);
      expect((await runtime.contract({})).systemPrompt).toContain('first');
      expect(listSkills).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(listSkills).toHaveBeenCalledOnce();
      expect((await runtime.contract({})).systemPrompt).toContain('updated');
      expect(listSkills).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds cold discovery, keeps Sandbox tools available and recovers after a failed scan', async () => {
    vi.useFakeTimers();
    let scanSignal: AbortSignal | undefined;
    let finishLate!: (output: SandboxSkillCatalog) => void;
    const listSkills = vi.fn<SandboxExecutionPort['listSkills']>((signal) => {
      scanSignal = signal;
      return new Promise<SandboxSkillCatalog>((resolve) => {
        finishLate = resolve;
      });
    });
    const services = discoveryServices(listSkills);
    const runtime = bindToolRuntime(
      [
        { declaration: sandboxReadTool, runtime: sandboxRuntime },
        { declaration: sandboxExecTool, runtime: sandboxRuntime },
      ],
      services,
    );
    let contract: Awaited<ReturnType<typeof runtime.contract>> | undefined;
    const first = runtime.contract({}).then((value) => {
      contract = value;
    });
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(contract?.definitions.map(({ name }) => name)).toEqual([
        'sandbox.read',
        'sandbox.exec',
      ]);
      expect(scanSignal?.aborted).toBe(true);
      expect(contract?.systemPrompt).toBe('');
      await runtime.contract({});
      expect(listSkills).toHaveBeenCalledTimes(1);
      listSkills.mockResolvedValue(discoveryOutput('recovered catalog'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await runtime.contract({})).systemPrompt).toContain('recovered catalog');
      finishLate(discoveryOutput('late obsolete catalog'));
      await vi.advanceTimersByTimeAsync(0);
      expect((await runtime.contract({})).systemPrompt).not.toContain('late obsolete');
      expect(listSkills).toHaveBeenCalledTimes(2);
    } finally {
      finishLate(discoveryOutput('late obsolete catalog'));
      await first;
      vi.useRealTimers();
    }
  });

  it('lets one cold-load caller abort without poisoning another caller or the shared snapshot', async () => {
    vi.useFakeTimers();
    let finish!: (output: SandboxSkillCatalog) => void;
    const listSkills = vi.fn<SandboxExecutionPort['listSkills']>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const services = discoveryServices(listSkills);
    const controller = new AbortController();
    let firstResult: string | null | undefined;
    const first = loadSandboxSkillPrompt(services, controller.signal).then((value) => {
      firstResult = value;
    });
    const second = loadSandboxSkillPrompt(services, new AbortController().signal);
    try {
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(firstResult).toBeNull();
      finish(discoveryOutput('shared catalog'));
      expect(await second).toContain('shared catalog');
      expect(await loadSandboxSkillPrompt(services, new AbortController().signal)).toContain(
        'shared catalog',
      );
      expect(listSkills).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      finish(discoveryOutput('shared catalog'));
      await first;
      await second;
      vi.useRealTimers();
    }
  });

  it('retains a valid stale catalog on refresh timeout without retrying every model turn', async () => {
    vi.useFakeTimers();
    const listSkills = vi.fn<SandboxExecutionPort['listSkills']>(async () =>
      discoveryOutput('cached catalog'),
    );
    const services = discoveryServices(listSkills);
    try {
      expect(await loadSandboxSkillPrompt(services, new AbortController().signal)).toContain(
        'cached catalog',
      );
      listSkills.mockImplementation(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(await loadSandboxSkillPrompt(services, new AbortController().signal)).toContain(
        'cached catalog',
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await loadSandboxSkillPrompt(services, new AbortController().signal)).toContain(
        'cached catalog',
      );
      expect(listSkills).toHaveBeenCalledTimes(2);
      listSkills.mockResolvedValue(discoveryOutput('refreshed catalog'));
      await vi.advanceTimersByTimeAsync(30_000);
      await loadSandboxSkillPrompt(services, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(await loadSandboxSkillPrompt(services, new AbortController().signal)).toContain(
        'refreshed catalog',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares an empty catalog across concurrent cold loads', async () => {
    let finish!: (catalog: SandboxSkillCatalog) => void;
    const listSkills = vi.fn(
      () =>
        new Promise<SandboxSkillCatalog>((resolve) => {
          finish = resolve;
        }),
    );
    const services = discoveryServices(listSkills);
    const first = loadSandboxSkillPrompt(services, new AbortController().signal);
    const second = loadSandboxSkillPrompt(services, new AbortController().signal);
    await vi.waitFor(() => expect(listSkills).toHaveBeenCalledOnce());
    finish({ entries: [], truncated: false });
    await expect(Promise.all([first, second])).resolves.toEqual(['', '']);
  });

  it.each([
    { entries: discoveryOutput('partial').entries, truncated: true },
    { entries: [], truncated: true },
  ])('tells the model when the server returns a partial catalog (%#)', async (catalog) => {
    const services = discoveryServices(async () => catalog);
    expect(await loadSandboxSkillPrompt(services, new AbortController().signal)).toContain(
      'The Skill list is truncated',
    );
  });
});
