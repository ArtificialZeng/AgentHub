// What the development hub's fake agents do with workbench tasks, and the demo project it starts with. They edit real
// files in scratch git worktrees, so diffs, merges and reviews on the phone are the real thing.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../src/lib/config.ts';
import { rawDb } from '../src/lib/store.ts';
import type { Workbench } from '../src/workbench/index.ts';

const CART = `import { api } from './api';

export interface Item { id: string; price: number; qty: number }

/** Total of the cart in cents. */
export function total(items: Item[]): number {
  let sum = 0;
  for (const it of items) {
    sum = sum + it.price * it.qty;
  }
  return sum;
}

export async function checkout(items: Item[]) {
  const amount = total(items);
  return api.post('/orders', { items, amount });
}
`;
const versions: Record<string, (s: string) => [string, string][]> = {
  claude: (s) => [
    ['src/cart.ts', s.replace("import { api } from './api';", "import { api } from './api';\nimport { applyCoupon, type Coupon } from './coupon';").replace('checkout(items: Item[]) {\n  const amount = total(items);', 'checkout(items: Item[], coupon?: Coupon) {\n  const amount = applyCoupon(total(items), coupon);').replace('{ items, amount }', '{ items, amount, coupon: coupon?.code }')],
    ['src/coupon.ts', "export interface Coupon { code: string; percent?: number; cents?: number; until: number }\n\n/** Price after the coupon; never below zero, expired coupons change nothing. */\nexport function applyCoupon(amount: number, c?: Coupon, now = Date.now()): number {\n  if (!c || c.until < now) return amount;\n  const off = c.percent ? Math.round((amount * c.percent) / 100) : c.cents ?? 0;\n  return Math.max(0, amount - off);\n}\n"],
    ['test/coupon.test.ts', "import { applyCoupon } from '../src/coupon';\n\nconst later = Date.now() + 1e6;\ntest('percent', () => expect(applyCoupon(1000, { code: 'A', percent: 15, until: later })).toBe(850));\ntest('never negative', () => expect(applyCoupon(300, { code: 'B', cents: 500, until: later })).toBe(0));\ntest('expired', () => expect(applyCoupon(1000, { code: 'C', percent: 50, until: 1 })).toBe(1000));\n"],
  ],
  codex: (s) => [['src/cart.ts', s.replace('  return sum;\n}', '  return sum;\n}\n\nconst COUPONS: Record<string, number> = { SAVE10: 10, SAVE20: 20 };\n\nexport function discount(sum: number, code?: string): number {\n  const percent = code ? COUPONS[code.toUpperCase()] : undefined;\n  return percent ? sum - Math.round((sum * percent) / 100) : sum;\n}').replace('checkout(items: Item[]) {\n  const amount = total(items);', 'checkout(items: Item[], code?: string) {\n  const amount = discount(total(items), code);')]],
  opencode: (s) => [['src/cart.ts', s.replace('  let sum = 0;\n  for (const it of items) {\n    sum = sum + it.price * it.qty;\n  }\n  return sum;', '  return items.reduce((sum, it) => sum + it.price * it.qty, 0);').replace('const amount = total(items);', 'const amount = total(items); // TODO: coupon')]],
};
const REPORT: Record<string, string> = {
  claude: '优惠码已经加上：\n\n- 新增 `src/coupon.ts`，支持按比例和固定金额两种优惠，过期自动失效，金额不会小于 0\n- `checkout()` 多了可选的 `coupon` 参数，订单里会带上优惠码\n- 补了 3 个单元测试，全部通过\n\n没有做的：优惠码的后台管理页面。',
  codex: '在 `src/cart.ts` 里加了 `discount()`，支持 SAVE10 和 SAVE20 两个优惠码，结算时自动计算。没有加测试。',
  opencode: '把 `total()` 改成了 `reduce` 写法，优惠码部分留了 TODO。',
};

export function act(agent: string, text: string, cwd?: string): { think: string; tool: string; ms: number; run: () => string } | undefined {
  if (text.startsWith('You are the planner')) return { think: '先看一下仓库结构，再决定怎么拆。', tool: '⚙ Read src/cart.ts', ms: 1500, run: () => '看过 cart.ts 和 api.ts，建议拆成 4 步：先定数据结构，再接结算页和文档，最后一起回归。\n\n```json\n' + JSON.stringify({ tasks: [
    { id: 'a', title: '优惠码数据结构与接口', spec: '在 src/coupon.ts 里定义优惠码类型和校验函数，并写单元测试。', agent: 'claude', deps: [] },
    { id: 'b', title: '结算页接入优惠码', spec: '在 src/cart.ts 的 checkout() 里使用优惠码，金额不能小于 0。', agent: 'codex', deps: ['a'] },
    { id: 'c', title: '补充文档', spec: '在 README.md 里说明优惠码的用法。', agent: 'opencode', deps: ['a'] },
    { id: 'd', title: '整体回归测试', spec: '合并前跑一遍全部测试，修掉发现的问题。', agent: 'claude', deps: ['b', 'c'] }] }) + '\n```' };
  if (text.startsWith('Several developers solved')) return { think: '逐个看改动。', tool: '⚙ Read diff', ms: 1500, run: () => 'Claude 的版本最完整：类型、边界（过期、负数）和测试都有。`src/coupon.ts:6` 的四舍五入也处理了。\n\nCodex 的版本能用，但优惠码写死在 `src/cart.ts:14`，也没有测试。\n\nOpenCode 只做了重构，优惠码没有实现。\n\n```json\n{"winner": 1, "reason": "只有它完整实现了需求并带有测试"}\n```' };
  if (!cwd || !fs.existsSync(path.join(cwd, 'src/cart.ts')) || !/AgentHub task|Review comments/.test(text)) return undefined;
  return { think: '先读 src/cart.ts，确认金额是怎么算的。', tool: '$ npm test  (exit 0)\n✓ 3 passed', ms: agent === 'claude' ? 2600 : 2000, run: () => {
    const s = fs.readFileSync(path.join(cwd, 'src/cart.ts'), 'utf8');
    if (text.startsWith('Review')) { fs.writeFileSync(path.join(cwd, 'src/cart.ts'), s.replace('/** Total of the cart in cents. */', '/** Total of the cart in cents, before any discount. */')); return '已按批注修改，每条都处理了。'; }
    for (const [f, body] of (versions[agent] ?? versions.codex)(s)) { fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true }); fs.writeFileSync(path.join(cwd, f), body); }
    return REPORT[agent] ?? REPORT.codex;
  } };
}

export async function seedWorkbench(wb: Workbench) {
  // terminals start a plain shell with a neutral prompt
  const shell = path.join(DATA_DIR, 'demo-shell'); fs.writeFileSync(shell, "#!/bin/bash\nexport PS1='\\W $ ' BASH_SILENCE_DEPRECATION_WARNING=1\nexec /bin/bash --noprofile --norc\n", { mode: 0o755 }); process.env.SHELL = shell;
  const dir = path.join(DATA_DIR, 'demo', 'shop');
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'ignore' });
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/cart.ts'), CART); fs.writeFileSync(path.join(dir, 'src/api.ts'), "export const api = { post: (url: string, body: unknown) => fetch(url, { method: 'POST', body: JSON.stringify(body) }) };\n");
    fs.writeFileSync(path.join(dir, 'README.md'), '# shop\n\nA small demo shop.\n'); fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "shop", "version": "1.0.0" }\n');
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Demo'); git('config', 'user.email', 'demo@example.com'); git('add', '-A'); git('commit', '-qm', 'Shop with a cart');
  }
  const call = (m: string, p: any = {}) => wb.rpc.call(m, p, { via: 'local' });
  const p = await call('project.add', { path: dir });
  await call('project.update', { id: p.id, commands: [{ name: '跑测试', cmd: 'npm test' }, { name: '看日志', cmd: 'git log --oneline | head' }] });
  await call('run.create', { kind: 'race', title: '结算支持优惠码', goal: '结算时支持输入优惠码：按比例或固定金额减免，过期无效，金额不能小于 0，要有单元测试。', project: p.id, agents: ['claude', 'codex', 'opencode'] });
  await call('run.create', { kind: 'plan', title: '优惠码功能上线', goal: '把优惠码功能完整做出来，包括接口、结算页、文档和测试。', project: p.id, agents: ['claude', 'codex', 'opencode'] });
  await call('automation.save', { title: '工作日早报', prompt: '总结昨天的提交和今天要注意的问题', agent: 'claude', cron: '0 9 * * 1-5', reuse: true });
  await call('automation.save', { title: '每周依赖检查', prompt: '检查过期依赖，能安全升级的直接升级并跑测试', agent: 'codex', project: p.id, cron: '0 10 * * 1', on: false });
  if (process.env.DEV_ASK !== '0') setTimeout(() => call('gate.ask', { agent: 'codex', question: '优惠码要不要允许和会员折扣叠加？叠加后最低可能到 6 折。', options: ['允许叠加', '不叠加，取较大的', '先不做'], waitSec: 1 }).catch(() => {}), 9000);
  const ins = rawDb.prepare('insert or replace into wb_usage (day, agent, model, inp, outp, cr, cw, n) values (?, ?, ?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < 14; i++) { const d = new Date(Date.now() - i * 86400e3); const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; const w = [0, 6].includes(d.getDay()) ? 0.3 : 1; const k = (n: number) => Math.round(n * w * (0.7 + ((i * 7) % 5) / 8)); ins.run(day, 'claude', 'opus', k(420000), k(96000), k(5200000), k(310000), k(160)); ins.run(day, 'codex', 'gpt', k(610000), k(74000), k(3900000), 0, k(120)); if (i % 2) ins.run(day, 'opencode', '', k(180000), k(22000), 0, 0, k(30)); }
}
