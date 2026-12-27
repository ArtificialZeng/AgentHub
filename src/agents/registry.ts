// Which command-line agents take part: everything from the catalogue that is installed on this computer, plus what the
// owner added in config.json → agents.cli, minus what they switched off there.
import { CLI_AGENTS, type CliAgentSpec } from './catalog.ts';
import { cli } from '../lib/platform.ts';
import type { Config } from '../lib/config.ts';

/** config.json → agents.cli.<id>. For an agent of the catalogue every field is optional; a new one needs cmd + turn. */
export interface CliAgentConfig extends Partial<CliAgentSpec> { enabled?: boolean }

export function cliAgentSpecs(cfg: Config): (CliAgentSpec & { found: boolean; enabled: boolean })[] {
  const own = cfg.agents.cli ?? {};
  const out: (CliAgentSpec & { found: boolean; enabled: boolean })[] = [];
  const put = (base: CliAgentSpec | undefined, id: string) => {
    const { enabled, autoApprove: _own, ...o } = (own[id] ?? {}) as any;
    const s = { ...base, ...o, id } as CliAgentSpec;
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(id) || !s.cmd || !Array.isArray(s.turn) || !s.turn.some((x) => String(x).includes('{prompt}'))) return;
    s.label ??= id; s.out ??= 'text';
    out.push({ ...s, found: cli(s.cmd).found, enabled: enabled !== false });
  };
  for (const s of CLI_AGENTS) put(s, s.id);
  for (const id of Object.keys(own)) if (!CLI_AGENTS.some((s) => s.id === id)) put(undefined, id);
  return out;
}
