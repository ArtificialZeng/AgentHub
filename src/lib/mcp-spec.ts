// How an agent process launches the AgentHub MCP server.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './config.ts';
import type { AgentId } from './types.ts';

export const MCP_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../mcp.ts');

export function mcpSpec(agent: AgentId) {
  return {
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', MCP_SCRIPT],
    env: { AGENTHUB_AGENT: agent, AGENTHUB_DATA: DATA_DIR },
  };
}

/** Claude Code --mcp-config file for hub-managed sessions. */
export function claudeMcpConfigFile(): string {
  const f = path.join(DATA_DIR, 'mcp-claude.json');
  fs.writeFileSync(f, JSON.stringify({ mcpServers: { agenthub: { type: 'stdio', ...mcpSpec('claude') } } }, null, 2));
  return f;
}
