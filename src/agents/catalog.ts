// Command-line coding agents AgentHub can drive without a dedicated integration.
//
// Every entry says how to run one turn without a terminal (`turn`), how to continue the same conversation (`resume`),
// and what the output looks like (`out`). `tui` is what the terminal panel starts. The list of agents and their command
// names follows orca's agent catalogue (https://github.com/stablyai/orca, MIT, see THIRD_PARTY_NOTICES.md); the turn /
// resume / output parts are AgentHub's own. `tested` marks the ones that were run end to end with AgentHub; the others
// follow each tool's documented headless mode. Anything here can be changed, and any other command added, in
// config.json → agents.cli.

/** How a tool prints a turn: plain text, OpenCode's JSON events, agy's events, or Claude-Code-style stream-json. */
export type OutputKind = 'text' | 'opencode' | 'agy' | 'stream-json';
export interface CliAgentSpec {
  id: string;
  label: string;
  cmd: string;
  /** Arguments for one turn. {prompt} = the message, {model} = the chosen model. */
  turn: string[];
  /** Added when a conversation goes on. {session} = the id the tool reported for it. */
  resume?: string[];
  model?: string[];
  /** Added only when the owner turned on autoApprove for this agent: the tool then no longer asks before acting. */
  autoApprove?: string[];
  /** Command that prints the available models, one per line. */
  listModels?: string[];
  out: OutputKind;
  tui?: string;
  color?: string;
  tested?: boolean;
}

export const CLI_AGENTS: CliAgentSpec[] = [
  { id: 'opencode', label: 'OpenCode', cmd: 'opencode', turn: ['run', '--format', 'json', '{prompt}'], resume: ['--session', '{session}'], model: ['--model', '{model}'], autoApprove: ['--auto'], listModels: ['models'], out: 'opencode', color: '#3D3D3D', tested: true },
  { id: 'agy', label: 'Antigravity CLI', cmd: 'agy', turn: ['--output-format', 'stream-json', '--mode', 'accept-edits', '-p', '{prompt}'], resume: ['--conversation', '{session}'], model: ['--model', '{model}'], autoApprove: ['--dangerously-skip-permissions'], listModels: ['models'], out: 'agy', color: '#7C5CFC', tested: true },
  { id: 'gemini', label: 'Gemini', cmd: 'gemini', turn: ['--output-format', 'stream-json', '--approval-mode', 'auto_edit', '-p', '{prompt}'], resume: ['--resume', '{session}'], model: ['--model', '{model}'], autoApprove: ['--yolo'], out: 'stream-json', color: '#4285F4' },
  { id: 'cursor', label: 'Cursor', cmd: 'cursor-agent', turn: ['-p', '--output-format', 'stream-json', '{prompt}'], resume: ['--resume', '{session}'], model: ['--model', '{model}'], autoApprove: ['--force'], out: 'stream-json', color: '#1F1F1F' },
  { id: 'qwen', label: 'Qwen Code', cmd: 'qwen', turn: ['--output-format', 'stream-json', '--approval-mode', 'auto-edit', '-p', '{prompt}'], resume: ['--resume', '{session}'], model: ['--model', '{model}'], autoApprove: ['--yolo'], out: 'stream-json', color: '#615CED' },
  { id: 'copilot', label: 'GitHub Copilot', cmd: 'copilot', turn: ['-p', '{prompt}'], model: ['--model', '{model}'], autoApprove: ['--allow-all-tools'], out: 'text', color: '#24292F' },
  { id: 'amp', label: 'Amp', cmd: 'amp', turn: ['-x', '{prompt}'], autoApprove: ['--dangerously-allow-all'], out: 'text', color: '#F34E3F' },
  { id: 'droid', label: 'Droid', cmd: 'droid', turn: ['exec', '--auto', 'low', '{prompt}'], model: ['--model', '{model}'], out: 'text', color: '#D56A26' },
  { id: 'grok', label: 'Grok', cmd: 'grok', turn: ['-p', '{prompt}'], model: ['--model', '{model}'], out: 'text', color: '#111111' },
  { id: 'kimi', label: 'Kimi', cmd: 'kimi', turn: ['--print', '-p', '{prompt}'], model: ['--model', '{model}'], out: 'text', color: '#1A1A2E' },
  { id: 'goose', label: 'Goose', cmd: 'goose', turn: ['run', '-t', '{prompt}'], out: 'text', color: '#0B7285' },
  { id: 'aider', label: 'Aider', cmd: 'aider', turn: ['--no-pretty', '--no-stream', '--yes-always', '--message', '{prompt}'], model: ['--model', '{model}'], out: 'text', color: '#14B014' },
  { id: 'crush', label: 'Crush', cmd: 'crush', turn: ['run', '{prompt}'], out: 'text', color: '#6B50FF' },
  { id: 'auggie', label: 'Auggie', cmd: 'auggie', turn: ['--print', '{prompt}'], model: ['--model', '{model}'], out: 'text', color: '#1AA049' },
  { id: 'pi', label: 'Pi', cmd: 'pi', turn: ['-p', '{prompt}'], out: 'text', color: '#8A5CF6' },
  { id: 'kiro', label: 'Kiro', cmd: 'kiro-cli', turn: ['chat', '--no-interactive', '{prompt}'], out: 'text', color: '#7138CC' },
  { id: 'kilo', label: 'Kilo Code', cmd: 'kilo', turn: ['run', '{prompt}'], out: 'text', color: '#B08900' },
];

/** Commands the terminal panel offers for the agents that have their own integration. */
export const BUILTIN_TUI: Record<string, string> = { claude: 'claude', codex: 'codex', deepseek: 'codewhale' };
