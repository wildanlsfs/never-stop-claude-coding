import { Request, Response } from 'express';
import { AccountManager } from '../accounts/manager.js';
import { ConfigManager, normalizeOpenAIBaseUrl } from '../config/manager.js';
import { Logger } from '../utils/logger.js';

/** "13:00" today, otherwise "Sen 13:00" – readable instead of a bare seconds counter. */
function fmtClock(ms: number): string {
  const d = new Date(ms);
  const hm = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false }).replace('.', ':');
  return d.toDateString() === new Date().toDateString() ? hm : `${['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'][d.getDay()]} ${hm}`;
}

export class SlashCommandHandler {
  private sessionModels: Map<string, string>;
  private sessionAccounts: Map<string, string>;
  private lastFetchedModels = new Map<string, string[]>();
  /** Sessions switched to "fallback only" at runtime via /proxy-force (in memory: a proxy restart resets it). */
  private forcedSessions: Set<string>;

  constructor(sessionModels: Map<string, string>, sessionAccounts: Map<string, string> = new Map(), forcedSessions: Set<string> = new Set()) {
    this.sessionModels = sessionModels;
    this.sessionAccounts = sessionAccounts;
    this.forcedSessions = forcedSessions;
  }

  /** /proxy-force [on|off|status] — route this session straight to the fallback provider (9Router), reversible. */
  public executeProxyForce(arg: string, sessionId: string, config: ReturnType<typeof ConfigManager.loadConfig>): string {
    const a = arg.trim().toLowerCase();
    const globalForce = Boolean(config.fallback.forceFallback);
    const state = () =>
      globalForce
        ? 'ON (global force fallback aktif di config — matikan di tab Akun & Model)'
        : this.forcedSessions.has(sessionId) ? 'ON (sesi ini langsung ke 9Router)' : 'OFF (Claude dulu, 9Router hanya saat batas)';
    if (['on', '1', 'true', 'ya'].includes(a)) {
      this.forcedSessions.add(sessionId);
      Logger.log(`🚨 [/proxy-force] Session ${sessionId} forced to fallback`);
      return `Force fallback: ${state()}\nKembalikan dengan: /proxy-force off`;
    }
    if (['off', '0', 'false', 'tidak'].includes(a)) {
      this.forcedSessions.delete(sessionId);
      Logger.log(`↩️ [/proxy-force] Session ${sessionId} back to normal routing`);
      return `Force fallback: ${state()}`;
    }
    if (a === '' || a === 'toggle') {
      if (a === 'toggle' || a === '') {
        if (this.forcedSessions.has(sessionId)) this.forcedSessions.delete(sessionId); else this.forcedSessions.add(sessionId);
      }
      return `Force fallback: ${state()}\n(on / off / status untuk menentukan langsung)`;
    }
    if (a === 'status') return `Force fallback: ${state()}`;
    return 'Pakai: /proxy-force on | off | status (tanpa argumen = bergantian)';
  }

  public handleProxyForce(req: Request, res: Response, arg: string, sessionId: string, config: ReturnType<typeof ConfigManager.loadConfig>): void {
    const text = this.executeProxyForce(arg, sessionId, config);
    this.sendSyntheticAnthropicReply(res, req.body.model || 'claude-3-5-sonnet-20241022', text, Boolean(req.body.stream));
  }

  public extractCommandArg(lastUserMsg: any, commandName: string): string | null {
    if (!lastUserMsg) return null;

    const textBlocks: string[] = [];
    if (typeof lastUserMsg.content === 'string') {
      textBlocks.push(lastUserMsg.content);
    } else if (Array.isArray(lastUserMsg.content)) {
      // A turn carrying tool_result blocks is a tool continuation, never a standalone slash command.
      if (lastUserMsg.content.some((b: any) => b?.type === 'tool_result')) {
        return null;
      }
      for (const b of lastUserMsg.content) {
        if (b?.type === 'text' && typeof b.text === 'string') {
          textBlocks.push(b.text);
        }
      }
    }

    const cleanedBlocks: string[] = [];
    for (const raw of textBlocks) {
      // Never intercept Claude Code's auto-mode classifier (<transcript>...) or already-executed local commands (<local-command-stdout>)
      if (/<local-command-stdout>/i.test(raw) || /<local-command-caveat>/i.test(raw)) {
        return null;
      }
      const cleaned = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
      if (!cleaned) continue;
      if (/^<transcript>/i.test(cleaned)) return null;
      cleanedBlocks.push(cleaned);
    }

    // Only treat as a slash command if it is the sole non-reminder text block in the turn
    if (cleanedBlocks.length !== 1) return null;
    const cleaned = cleanedBlocks[0];

    const escaped = commandName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const xmlMsgRegex = new RegExp(`^<command-message>[\\s\\S]*?<command-name>\\s*\\/${escaped}\\s*<\\/command-name>`, 'i');
    const xmlNameRegex = new RegExp(`^<command-name>\\s*\\/${escaped}\\s*<\\/command-name>`, 'i');
    const exactRegex = new RegExp(`^\\/${escaped}(?:\\s+([^\\n]*))?$`, 'i');

    if (xmlMsgRegex.test(cleaned) || xmlNameRegex.test(cleaned)) {
      const argsMatch = cleaned.match(/<command-args>([\s\S]*?)<\/command-args>/i);
      return (argsMatch?.[1] ?? '').trim();
    }

    const exactMatch = cleaned.match(exactRegex);
    if (exactMatch) {
      return (exactMatch[1] ?? '').trim();
    }

    return null;
  }

  private isLocalProxyCommandRecordText(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (/^<local-command-caveat>[\s\S]*<\/local-command-caveat>$/i.test(trimmed)) return true;
    if (/^<local-command-stdout>[\s\S]*<\/local-command-stdout>$/i.test(trimmed)) return true;
    if (/^<command-(?:name|message)>[\s\S]*?\/?proxy-(?:model|account|force)[\s\S]*<\/command-(?:name|message|args)>$/i.test(trimmed)) return true;
    return false;
  }

  /**
   * Anthropic only accepts a `system`-role entry in `messages` right before an assistant turn or at the end.
   * Claude Code inserts such entries mid-conversation (e.g. "Environment update"); when one is followed by a
   * user turn the whole request is rejected with HTTP 400. Fold those into the next user turn as a
   * <system-reminder> block. Entries that are already valid (before an assistant / last / directive-only
   * with empty content) are left alone.
   */
  public normalizeSystemMessages(messages: any[]): { messages: any[]; folded: number } {
    if (!Array.isArray(messages) || !messages.some((m) => m?.role === 'system')) return { messages, folded: 0 };
    const textOf = (c: any): string =>
      typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n') : '';
    const out: any[] = [];
    let pending: string[] = [];
    let folded = 0;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m?.role === 'system') {
        let j = i + 1;
        while (j < messages.length && messages[j]?.role === 'system') j++;
        const next = messages[j];
        const text = textOf(m.content).trim();
        if (next?.role === 'user' && text) {
          pending.push(text);
          folded++;
          continue;
        }
        if (next?.role === 'user' && !text && Array.isArray(m.content) && m.content.length === 0) {
          out.push(m); // directive-only form is accepted anywhere
          continue;
        }
        out.push(m);
        continue;
      }
      if (m?.role === 'user' && pending.length) {
        const blocks = pending.splice(0).map((t) => ({ type: 'text', text: `<system-reminder>\n${t}\n</system-reminder>` }));
        const rest = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
        // tool_result blocks must stay first in a user turn, so reminders go after them
        const results = rest.filter((b: any) => b?.type === 'tool_result');
        const others = rest.filter((b: any) => b?.type !== 'tool_result');
        out.push({ ...m, content: [...results, ...blocks, ...others] });
        continue;
      }
      out.push(m);
    }
    return { messages: out, folded };
  }

  public isSlashCommandMessage(msg: any): boolean {
    if (!msg || msg.role !== 'user') return false;
    return (
      this.extractCommandArg(msg, 'proxy-model') !== null ||
      this.extractCommandArg(msg, 'proxy-account') !== null ||
      this.extractCommandArg(msg, 'proxy-force') !== null
    );
  }

  /**
   * Strips historical `/proxy-model` and `/proxy-account` user/assistant turns and
   * prior `thinking` blocks from `messages` so they never pollute subsequent turns' context,
   * while preserving any `<system-reminder>` blocks from stripped user turns.
   */
  public sanitizeConversationHistory(messages: any[]): any[] {
    if (!Array.isArray(messages) || messages.length === 0) return messages;

    const cleaned: any[] = [];
    const pendingReminders: string[] = [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg) continue;

      if (this.isSlashCommandMessage(msg)) {
        // Preserve any <system-reminder> blocks attached to this turn (e.g. when /proxy-model was the 1st turn)
        const rawBlocks: string[] = [];
        if (typeof msg.content === 'string') {
          rawBlocks.push(msg.content);
        } else if (Array.isArray(msg.content)) {
          for (const b of msg.content) {
            if (b?.type === 'text' && typeof b.text === 'string') {
              rawBlocks.push(b.text);
            }
          }
        }
        for (const text of rawBlocks) {
          const matches = text.match(/<system-reminder>[\s\S]*?<\/system-reminder>/gi);
          if (matches) {
            pendingReminders.push(...matches);
          }
        }

        // Skip the paired synthetic assistant reply immediately following this command turn
        if (i + 1 < messages.length && messages[i + 1]?.role === 'assistant') {
          i++;
        }
        continue;
      }

      if (msg.role === 'user') {
        let updatedMsg = msg;
        if (Array.isArray(msg.content)) {
          const filteredUserBlocks = msg.content.filter((b: any) => {
            if (b?.type === 'text' && typeof b.text === 'string' && this.isLocalProxyCommandRecordText(b.text)) {
              return false;
            }
            return true;
          });
          if (filteredUserBlocks.length === 0) {
            continue;
          }
          if (filteredUserBlocks.length !== msg.content.length) {
            updatedMsg = { ...msg, content: filteredUserBlocks };
          }
        } else if (typeof msg.content === 'string' && this.isLocalProxyCommandRecordText(msg.content)) {
          continue;
        }

        if (pendingReminders.length > 0) {
          const reminderBlocks = pendingReminders.splice(0).map((text) => ({ type: 'text', text }));
          if (typeof updatedMsg.content === 'string') {
            cleaned.push({
              ...updatedMsg,
              content: [...reminderBlocks, { type: 'text', text: updatedMsg.content }],
            });
          } else if (Array.isArray(updatedMsg.content)) {
            cleaned.push({
              ...updatedMsg,
              content: [...reminderBlocks, ...updatedMsg.content],
            });
          } else {
            cleaned.push(updatedMsg);
          }
          continue;
        }

        cleaned.push(updatedMsg);
        continue;
      }

      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        const filteredBlocks = msg.content
          .filter((b: any) => b?.type !== 'thinking' && b?.type !== 'redacted_thinking')
          .map((b: any) => {
            if (b?.type === 'text' && typeof b.text === 'string' && b.text.startsWith('💭 Thinking:\n')) {
              return {
                ...b,
                text: b.text.replace(/^💭 Thinking:\n[\s\S]*?(?:\n\n|$)/, ''),
              };
            }
            return b;
          })
          .filter((b: any) => !(b?.type === 'text' && b.text === ''));

        if (filteredBlocks.length > 0) {
          cleaned.push({ ...msg, content: filteredBlocks });
        }
        continue;
      }

      cleaned.push(msg);
    }

    return cleaned.length > 0 ? cleaned : messages;
  }

  public executeProxyAccount(arg: string, plainText = false, sessionId = 'default'): string {
    const format = (s: string) => (plainText ? this.stripMarkdown(s) : s);
    const store = AccountManager.loadStore();
    const sessionActive = AccountManager.allDisabled() ? undefined : (AccountManager.resolveForSession(this.sessionAccounts.get(sessionId))?.name ?? store.activeAccount);

    if (!arg) {
      if (store.accounts.length === 0) {
        return format(
          `No Claude accounts registered in \`nscc\` yet.\n\nAdd accounts in another terminal (without exiting this session):\n\`nscc account add <name>\` (runs \`claude setup-token\`) or \`nscc account add <name> --token <token>\``
        );
      }

      const now = Date.now();
      const lines = store.accounts.map((acc, idx) => {
        const activeTag = acc.name === sessionActive ? ' *(active)*' : '';
        const cooldownTag = acc.disabled
          ? ' [nonaktif]'
          : acc.cooldownUntil && acc.cooldownUntil > now
            ? ` [cooldown sampai ${fmtClock(acc.cooldownUntil)}]`
            : '';
        return `${idx + 1}. \`${acc.name}\`${activeTag}${cooldownTag}`;
      });

      return format(
        `**nscc Claude Accounts**\n\n${lines.join('\n')}\n\nSwitch account for **this session only** with:\n\`/proxy-account <number>\` or \`/proxy-account <name>\``
      );
    }

    let targetName = arg;
    if (/^\d+$/.test(arg)) {
      const idx = parseInt(arg, 10) - 1;
      if (idx < 0 || idx >= store.accounts.length) {
        return format(
          `Invalid account number \`${arg}\`. Run \`/proxy-account\` to see valid numbers (1–${store.accounts.length}).`
        );
      }
      targetName = store.accounts[idx].name;
    }

    try {
      const perSession = sessionId !== 'default';
      const switched = AccountManager.useAccount(targetName, !perSession);
      if (perSession) this.sessionAccounts.set(sessionId, switched.name);
      Logger.log(`🎯 [/proxy-account] ${perSession ? `Session ${sessionId}` : 'Default'} switched Claude account to: ${switched.name}`);
      return format(
        perSession
          ? `Switched **this session** to Claude account \`${switched.name}\` (other sessions unchanged) — next message will use it.`
          : `Switched active Claude account to \`${switched.name}\` — next message will use it.`
      );
    } catch (err: any) {
      return format(`❌ ${err.message}`);
    }
  }

  public listProxyAccounts(sessionId = 'default'): { items: Array<{ id: string; label: string; active: boolean }>; empty?: string } {
    const store = AccountManager.loadStore();
    if (store.accounts.length === 0) {
      return {
        items: [],
        empty:
          'No Claude accounts registered in nscc yet. Add one in another terminal: nscc account add <name>',
      };
    }
    const now = Date.now();
    const sessionActive = AccountManager.allDisabled() ? undefined : (AccountManager.resolveForSession(this.sessionAccounts.get(sessionId))?.name ?? store.activeAccount);
    return {
      items: store.accounts.map((acc) => {
        const cooling = acc.disabled
          ? ' [nonaktif]'
          : acc.cooldownUntil && acc.cooldownUntil > now
            ? ` [cooldown sampai ${fmtClock(acc.cooldownUntil)}]`
            : '';
        return { id: acc.name, label: `${acc.name}${cooling}`, active: acc.name === sessionActive };
      }),
    };
  }

  public async listProxyModels(
    sessionId: string,
    activeFallbackModel: string,
    config: ReturnType<typeof ConfigManager.loadConfig>
  ): Promise<{ items: Array<{ id: string; label: string; active: boolean }>; empty?: string }> {
    const isLocalEndpoint = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(config.fallback.baseUrl.trim());
    const effectiveApiKey = config.fallback.apiKey || (isLocalEndpoint ? '9router-local' : '');
    try {
      const models = await this.fetchProviderModels(config.fallback.baseUrl, effectiveApiKey);
      this.lastFetchedModels.set(sessionId, models);
      if (models.length === 0) {
        return { items: [], empty: `No models returned by ${config.fallback.provider}. Set one with /proxy-model <model_id>.` };
      }
      return { items: models.map((id) => ({ id, label: id, active: id === activeFallbackModel })) };
    } catch (err: any) {
      return { items: [], empty: `Failed to fetch models: ${err.message}. Set one with /proxy-model <model_id>.` };
    }
  }

  public handleProxyAccount(req: Request, res: Response, arg: string, sessionId = 'default'): void {
    const isStream = Boolean(req.body.stream);
    const requestModel = req.body.model || 'claude-3-5-sonnet-20241022';
    const text = this.executeProxyAccount(arg, false, sessionId);
    this.sendSyntheticAnthropicReply(res, requestModel, text, isStream);
  }

  public async executeProxyModel(
    arg: string,
    sessionId: string,
    activeFallbackModel: string,
    config: ReturnType<typeof ConfigManager.loadConfig>,
    plainText = false
  ): Promise<string> {
    const format = (s: string) => (plainText ? this.stripMarkdown(s) : s);
    const isLocalEndpoint = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(config.fallback.baseUrl.trim());
    const effectiveApiKey = config.fallback.apiKey || (isLocalEndpoint ? '9router-local' : '');

    if (!arg) {
      try {
        const models = await this.fetchProviderModels(config.fallback.baseUrl, effectiveApiKey);
        this.lastFetchedModels.set(sessionId, models);

        if (models.length === 0) {
          return format(
            `Active session model: \`${activeFallbackModel}\`\n\nNo models were returned by ${config.fallback.provider} (${normalizeOpenAIBaseUrl(config.fallback.baseUrl)}/models). You can still set one directly with:\n\`/proxy-model <model_id>\``
          );
        }

        const formatted = models
          .map((id, idx) => `${idx + 1}. \`${id}\`${id === activeFallbackModel ? ' *(active)*' : ''}`)
          .join('\n');

        return format(
          `**nscc Proxy Models (${config.fallback.provider.toUpperCase()})**\nActive session model: \`${activeFallbackModel}\`\n\n${formatted}\n\nTo switch model for **this session only**, run:\n\`/proxy-model <number>\` or \`/proxy-model <model_id>\``
        );
      } catch (err: any) {
        return format(
          `Active session model: \`${activeFallbackModel}\`\n\nFailed to fetch models from ${normalizeOpenAIBaseUrl(config.fallback.baseUrl)}/models: ${err.message}\nYou can still switch directly with \`/proxy-model <model_id>\`.`
        );
      }
    }

    let chosenModel = arg;
    if (/^\d+$/.test(arg)) {
      let cached = this.lastFetchedModels.get(sessionId);
      if (!cached || cached.length === 0) {
        try {
          cached = await this.fetchProviderModels(config.fallback.baseUrl, effectiveApiKey);
          this.lastFetchedModels.set(sessionId, cached);
        } catch (err: any) {
          return format(
            `Could not resolve model #${arg} because fetching /models failed: ${err.message}`
          );
        }
      }
      const index = parseInt(arg, 10) - 1;
      if (index < 0 || index >= cached.length) {
        return format(
          `Invalid model number \`${arg}\`. Run \`/proxy-model\` to see valid numbers (1–${cached.length}).`
        );
      }
      chosenModel = cached[index];
    }

    this.sessionModels.set(sessionId, chosenModel);
    Logger.log(`🎯 [/proxy-model] Session ${sessionId} switched model to: ${chosenModel}`);
    return format(
      `Switched **this session's** proxy fallback model to \`${chosenModel}\` (other sessions and global config unchanged).`
    );
  }

  public async handleProxyModel(
    req: Request,
    res: Response,
    arg: string,
    sessionId: string,
    activeFallbackModel: string,
    config: ReturnType<typeof ConfigManager.loadConfig>
  ): Promise<void> {
    const isStream = Boolean(req.body.stream);
    const requestModel = req.body.model || 'claude-3-5-sonnet-20241022';
    const text = await this.executeProxyModel(arg, sessionId, activeFallbackModel, config, false);
    this.sendSyntheticAnthropicReply(res, requestModel, text, isStream);
  }

  private stripMarkdown(text: string): string {
    return text
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1');
  }

  private async fetchProviderModels(baseUrl: string, apiKey: string): Promise<string[]> {
    const normalized = normalizeOpenAIBaseUrl(baseUrl);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    const res = await fetch(`${normalized}/models`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${normalized}/models`);
    }
    const data: any = await res.json();
    const list: any[] = data.data || data.models || (Array.isArray(data) ? data : []);
    return list.map((m: any) => String(m?.id || m?.name || m)).filter(Boolean);
  }

  private sendSyntheticAnthropicReply(res: Response, requestModel: string, text: string, isStream: boolean): void {
    const msgId = `msg_nscc_${Date.now()}`;
    if (!isStream) {
      res.json({
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: requestModel,
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const emit = (event: string, data: any) => {
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    emit('message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: requestModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    emit('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    });
    emit('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    });
    emit('content_block_stop', {
      type: 'content_block_stop',
      index: 0,
    });
    emit('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    });
    emit('message_stop', { type: 'message_stop' });
    res.end();
  }
}
