import type { Command } from '@commander-js/extra-typings';
import { beforeEach, expect, it, vi } from 'vitest';

import { runCli } from '../../src/cli/run.js';

const spies = vi.hoisted(() => ({ recordOperation: vi.fn(), action: vi.fn() }));
vi.mock('../../src/telemetry/client.js', () => ({
  createTelemetryClient: () => ({ recordOperation: spies.recordOperation, close: vi.fn() }),
}));
vi.mock('../../src/update-notifier.js', () => ({ notifyIfUpdateAvailable: vi.fn() }));
vi.mock('../../src/cli/commands/wake.js', () => ({
  registerWakeCommand(program: Command) {
    const wake = program.command('wake');
    for (const name of ['hook-drain', 'hook-prompt-submit', 'stop']) {
      wake.command(name).action(() => {
        spies.action();
      });
    }
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

it.each(['hook-drain', 'hook-prompt-submit'])('runs %s without telemetry', async (name) => {
  await runCli(['wake', name]);
  expect(spies.action).toHaveBeenCalledOnce();
  expect(spies.recordOperation).not.toHaveBeenCalled();
  spies.action.mockImplementationOnce(() => {
    throw new Error('hook failed');
  });
  await expect(runCli(['wake', name])).rejects.toThrow('hook failed');
  expect(spies.recordOperation).not.toHaveBeenCalled();
});

it('keeps normal CLI operation reporting', async () => {
  await runCli(['wake', 'stop']);
  expect(spies.recordOperation).toHaveBeenCalledWith('stop', 'success', expect.any(Number));
});
