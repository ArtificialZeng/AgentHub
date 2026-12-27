// Outgoing WhatsApp messages via a headless WhatsApp Web page (a linked device in its own Chrome profile).
// Never touches the user's screen, keyboard, clipboard or default Chrome profile. All sends are serialized + rate limited.
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { log } from '../adapters/base.ts';
import type { Config } from './config.ts';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
export type ChatRef = { title: string } | { phone: string };

export class WhatsAppWeb {
  private ctx?: BrowserContext;
  private page?: Page;
  private chain: Promise<unknown> = Promise.resolve();
  private lastSend = 0;
  ready = false;
  error?: string;
  /** Texts we sent recently (so readers of ChatStorage can recognise them). */
  readonly recentlySent = new Map<string, number>();

  private cfg: Config;
  constructor(cfg: Config) { this.cfg = cfg;}

  private starting?: Promise<void>;
  /** One launch at a time: a second caller (the retry loop and a send at the same moment) waits for the first instead of
   *  starting another Chrome on the same profile, which Chrome refuses ("ProcessSingleton"). */
  start(): Promise<void> {
    if (!this.starting) this.starting = this.launch().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async launch() {
    if (this.ctx) { await this.ctx.close().catch(() => {}); this.ctx = undefined; } // retry: drop the old browser first
    this.ctx = await chromium.launchPersistentContext(this.cfg.whatsapp.profileDir, {
      channel: 'chrome', headless: true, userAgent: UA, viewport: { width: 1280, height: 900 },
      args: ['--disable-blink-features=AutomationControlled'],
    });
    this.ctx.on('close', () => { this.ready = false; this.error = 'browser closed'; });
    this.page = this.ctx.pages()[0] ?? await this.ctx.newPage();
    await this.page.goto('https://web.whatsapp.com/', { waitUntil: 'domcontentloaded' });
    try {
      await this.page.waitForSelector('#pane-side', { timeout: 90000 });
      this.ready = true; this.error = undefined;
      log('whatsapp', 'WhatsApp Web ready (headless)');
    } catch {
      this.error = '未登录：请运行 node scripts/wa-link.ts 扫码';
      throw new Error(this.error);
    }
  }

  /** Own number (digits), from WhatsApp Web's local storage. */
  async ownNumber(): Promise<string | undefined> {
    const raw = await this.page!.evaluate(() => localStorage.getItem('last-wid-md') ?? localStorage.getItem('last-wid'));
    return raw?.replace(/"/g, '').match(/^(\d+)/)?.[1];
  }

  /** Own LID (privacy id, digits) — newer WhatsApp stores "Message yourself" under <lid>@lid. */
  async ownLid(): Promise<string | undefined> {
    return this.page!.evaluate(() => {
      for (let i = 0; i < localStorage.length; i++) {
        const v = localStorage.getItem(localStorage.key(i)!) ?? '';
        const m = v.replace(/"/g, '').match(/^(\d+)(?::\d+)?@lid$/);
        if (m) return m[1];
      }
      return undefined;
    });
  }

  send(chat: ChatRef, text: string): Promise<void> {
    const job = this.chain.then(() => this.doSend(chat, text));
    this.chain = job.catch(() => {});
    return job;
  }

  private async openChat(chat: ChatRef) {
    const p = this.page!;
    if ('phone' in chat) {
      await p.goto(`https://web.whatsapp.com/send?phone=${chat.phone}`, { waitUntil: 'domcontentloaded' });
      await p.waitForSelector('#main footer [contenteditable="true"]', { timeout: 60000 });
      return;
    }
    const sel = `#pane-side span[title="${chat.title.replace(/"/g, '\\"')}"]`;
    if (!(await p.locator(sel).first().isVisible().catch(() => false))) {
      const search = p.locator('input[data-tab="3"], [role="textbox"][data-tab="3"]').first();
      await search.click(); await search.fill(chat.title); await p.waitForTimeout(1500);
    }
    await p.locator(sel).first().click({ timeout: 15000 });
    await p.waitForTimeout(600);
    const header = ((await p.locator('#main header span[title], #main header span[dir="auto"]').first().textContent().catch(() => '')) ?? '').trim();
    if (header.toLowerCase() !== chat.title.toLowerCase()) throw new Error(`opened chat "${header}", expected "${chat.title}" — not sending`);
  }

  private async doSend(chat: ChatRef, text: string) {
    if (!this.ready) await this.start();
    const wait = this.lastSend + this.cfg.whatsapp.minIntervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const p = this.page!;
    await this.openChat(chat);
    const box = p.locator('#main footer [contenteditable="true"]').first();
    await box.click();
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) await p.keyboard.insertText(lines[i]);
      if (i < lines.length - 1) await p.keyboard.press('Shift+Enter'); // new line without sending
    }
    await p.waitForTimeout(150);
    await p.keyboard.press('Enter');
    this.lastSend = Date.now();
    this.recentlySent.set(text.trim(), Date.now());
    for (const [k, t] of this.recentlySent) if (Date.now() - t > 10 * 60000) this.recentlySent.delete(k);
    await p.waitForTimeout(500);
  }

  wasSentByUs(text: string | null) {
    return !!text && this.recentlySent.has(text.trim());
  }

  async stop() { await this.ctx?.close().catch(() => {}); }
}
