import { join } from 'node:path';

import type { Command } from '@commander-js/extra-typings';

import { writeArtifacts } from '../../artifacts/index.js';
import { startCloudGateway } from '../../oauth/http-server.js';
import { OAuthStore, parseScopes } from '../../oauth/store.js';
import { openContext } from '../context.js';

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, ...value.split(',').map((item) => item.trim()).filter(Boolean)];
}

export function registerServeCommand(program: Command): void {
  const serve = program
    .command('serve')
    .description(
      '启动基于 OAuth 2.1 + PKCE 的云端协作网关（只读任务进度记录 + 指定 Agent Steer 通讯 + Streamable HTTP MCP）',
    )
    .option('--host <host>', '监听地址', '127.0.0.1')
    .option('--port <port>', '监听端口', '8789')
    .option('--issuer <url>', '公网/隧道访问根地址（默认 http://<host>:<port>）')
    .option(
      '--admin-token <token>',
      '操作员 OAuth 授权审批密钥（默认读 CONCORD_OAUTH_ADMIN_TOKEN 或自动生成）',
    )
    .option(
      '--cors-origin <origin>',
      '允许跨域访问的 Origin 白名单（可重复或逗号分隔；默认允许全部非授权接口）',
      collectOption,
      [],
    )
    .action(async (options) => {
      const port = Number.parseInt(options.port, 10);
      if (!Number.isFinite(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid --port: ${options.port}`);
      }
      const context = openContext(process.cwd());
      const gateway = await startCloudGateway({
        repoRoot: context.repoRoot,
        concordPath: context.concordPath,
        repos: context.repos,
        host: options.host,
        port,
        issuer: options.issuer,
        adminToken: options.adminToken,
        allowedOrigins: options.corsOrigin.length > 0 ? options.corsOrigin : undefined,
        onWrite: () => {
          writeArtifacts(context.concordPath, context.repos);
        },
      });

      process.stderr.write(
        [
          `Concord OAuth Cloud Gateway listening on http://${gateway.host}:${String(gateway.port)}`,
          `  Workspace : ${context.repoRoot}`,
          `  Issuer    : ${gateway.issuer}`,
          `  MCP (HTTP): ${gateway.issuer}/mcp`,
          `  OAuth Meta: ${gateway.issuer}/.well-known/oauth-protected-resource`,
          `  REST API  : ${gateway.issuer}/api/v1/progress`,
          `  Admin Key : ${gateway.adminToken}`,
          '  Scopes    : progress:read (只读任务进度), agent:steer (指定智能体 Steer 通讯)',
          '',
        ].join('\n'),
      );

      await new Promise<void>((resolve) => {
        const stop = (): void => {
          void gateway.close().finally(() => {
            context.repos.db.close();
            resolve();
          });
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    });

  serve
    .command('mint-token')
    .description('无浏览器场景下直接签发受限 OAuth Bearer Token（支持 scope 与目标 Agent 白名单）')
    .option('--name <label>', '云端客户端名称', 'cloud-agent')
    .option('--scope <scopes>', '空格分隔的 OAuth scope（progress:read | agent:steer）', 'progress:read')
    .option(
      '--allow-agent <agent>',
      '仅允许 Steer 指定的 agent_id/别名（可重复或逗号分隔；省略则不限）',
      collectOption,
      [],
    )
    .option('--ttl <seconds>', 'Access Token 有效期秒数', '3600')
    .action((options) => {
      const context = openContext(process.cwd());
      const store = new OAuthStore(join(context.concordPath, 'oauth.db'));
      try {
        const ttl = Number.parseInt(options.ttl, 10);
        const scopes = parseScopes(options.scope);
        const { client, tokens } = store.mintDirectToken({
          clientName: options.name,
          scopes,
          allowedAgents: options.allowAgent.length > 0 ? options.allowAgent : null,
          ttlSeconds: Number.isFinite(ttl) ? ttl : 3600,
        });
        process.stdout.write(
          `${JSON.stringify(
            {
              client_id: client.clientId,
              client_name: client.clientName,
              access_token: tokens.accessToken,
              refresh_token: tokens.refreshToken,
              token_type: tokens.tokenType,
              expires_in: tokens.expiresIn,
              scope: tokens.scope,
              allowed_agents: tokens.allowedAgents,
            },
            null,
            2,
          )}\n`,
        );
      } finally {
        store.close();
        context.repos.db.close();
      }
    });

  serve
    .command('tokens')
    .description('列出当前活跃的 OAuth 授权令牌（不输出明文密钥）')
    .action(() => {
      const context = openContext(process.cwd());
      const store = new OAuthStore(join(context.concordPath, 'oauth.db'));
      try {
        const active = store.listActiveTokens();
        process.stdout.write(`${JSON.stringify(active, null, 2)}\n`);
      } finally {
        store.close();
        context.repos.db.close();
      }
    });

  serve
    .command('revoke')
    .description('吊销指定的 OAuth token、token_id 或 client_id')
    .argument('<target>', '原始 token、token_id 或 client_id')
    .action((target) => {
      const context = openContext(process.cwd());
      const store = new OAuthStore(join(context.concordPath, 'oauth.db'));
      try {
        const revoked = store.revoke(target);
        process.stdout.write(`${JSON.stringify({ revoked, target })}\n`);
      } finally {
        store.close();
        context.repos.db.close();
      }
    });
}
