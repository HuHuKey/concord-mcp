import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { createServer } from '../../src/server.js';

async function connect(repos: Repositories, session: string) {
  vi.stubEnv('CONCORD_AGENT_KIND', 'deepseek');
  vi.stubEnv('CONCORD_DSH_SESSION_ID', session);
  const server = createServer(repos);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'dsh-session-binding-test', version: '1' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    client,
    server,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

async function start(client: Client, task: string, agentId?: string) {
  return client.callTool({
    name: 'start_work',
    arguments: {
      task_id: task,
      title: task,
      kind: 'deepseek',
      ...(agentId ? { agent_id: agentId } : {}),
    },
  });
}

describe('DSH durable session identity binding', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('restores a custom identity after server restart and rejects a conflicting identity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-binding-test-'));
    const databasePath = join(dir, 'concord.db');
    const initialRepos = createRepositories(openDatabase(databasePath));
    const first = await connect(initialRepos, 'dsh-session-a');
    try {
      expect((await start(first.client, 'TASK-A', 'deepseek:custom-a')).isError).not.toBe(true);
    } finally {
      await first.close();
      initialRepos.db.close();
    }
    const repos = createRepositories(openDatabase(databasePath));
    const restarted = await connect(repos, 'dsh-session-a');
    try {
      const conflict = await start(restarted.client, 'TASK-CONFLICT', 'deepseek:other');
      expect(conflict.isError).toBe(true);
      expect(repos.tasks.get('TASK-CONFLICT')).toBeUndefined();
      expect((await start(restarted.client, 'TASK-B')).isError).not.toBe(true);
      expect(repos.tasks.get('TASK-B')?.agentId).toBe('deepseek:custom-a');
    } finally {
      await restarted.close();
      repos.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps different sessions and workspace databases isolated', async () => {
    const workspaceA = createRepositories(openDatabase(':memory:'));
    const workspaceB = createRepositories(openDatabase(':memory:'));
    const a = await connect(workspaceA, 'dsh-session-a');
    const b = await connect(workspaceA, 'dsh-session-b');
    const otherWorkspace = await connect(workspaceB, 'dsh-session-a');
    try {
      expect((await start(a.client, 'TASK-A', 'deepseek:custom-a')).isError).not.toBe(true);
      expect((await start(b.client, 'TASK-DUPLICATE', 'deepseek:custom-a')).isError).toBe(true);
      expect(workspaceA.tasks.get('TASK-DUPLICATE')).toBeUndefined();
      expect((await start(b.client, 'TASK-B', 'deepseek:custom-b')).isError).not.toBe(true);
      expect((await start(otherWorkspace.client, 'TASK-C', 'deepseek:custom-c')).isError).not.toBe(
        true,
      );
    } finally {
      await a.close();
      await b.close();
      await otherWorkspace.close();
    }
    const aAgain = await connect(workspaceA, 'dsh-session-a');
    const bAgain = await connect(workspaceA, 'dsh-session-b');
    const cAgain = await connect(workspaceB, 'dsh-session-a');
    try {
      expect((await start(aAgain.client, 'TASK-A2')).isError).not.toBe(true);
      expect((await start(bAgain.client, 'TASK-B2')).isError).not.toBe(true);
      expect((await start(cAgain.client, 'TASK-C2')).isError).not.toBe(true);
      expect(workspaceA.tasks.get('TASK-A2')?.agentId).toBe('deepseek:custom-a');
      expect(workspaceA.tasks.get('TASK-B2')?.agentId).toBe('deepseek:custom-b');
      expect(workspaceB.tasks.get('TASK-C2')?.agentId).toBe('deepseek:custom-c');
    } finally {
      await aAgain.close();
      await bAgain.close();
      await cAgain.close();
      workspaceA.db.close();
      workspaceB.db.close();
    }
  });
});
