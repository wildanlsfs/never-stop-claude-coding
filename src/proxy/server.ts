import express, { Request, Response, NextFunction } from 'express';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { AccountManager } from '../accounts/manager.js';
import { ConfigManager, normalizeOpenAIBaseUrl } from '../config/manager.js';
import { translateAnthropicRequestToOpenAI } from '../translator/request.js';
import { translateOpenAIResponseToAnthropic } from '../translator/response.js';
import { OpenAIToAnthropicSseStream } from '../translator/sse.js';
import { Logger } from '../utils/logger.js';
import { SlashCommandHandler } from './slash-commands.js';

interface SessionRequest extends Request {
  nsccSessionId?: string;
  nsccForceFallback?: boolean;
  nsccSessionModel?: string;
}

const ROTATABLE_STATUS_CODES = new Set([429, 529, 403, 401]);

export class ProxyServer {
  private app = express();
  private server: http.Server | null = null;
  private sessionModels = new Map<string, string>();
  private lastClientModels = new Map<string, string>();
  private sessionAccounts = new Map<string, string>();
  private forcedSessions = new Set<string>();
  private slashCommands = new SlashCommandHandler(this.sessionModels, this.sessionAccounts, this.forcedSessions);

  constructor() {
    this.app.use(express.json({ limit: '50mb' }));
    this.app.use((req: SessionRequest, _res: Response, next: NextFunction) => {
      let pathPart = req.url;
      while (true) {
        const sessionMatch = pathPart.match(/^\/s\/([^/]+)(\/.*)$/);
        if (sessionMatch) {
          req.nsccSessionId = decodeURIComponent(sessionMatch[1]);
          pathPart = sessionMatch[2];
          continue;
        }
        const forceMatch = pathPart.match(/^\/f(\/.*)$/);
        if (forceMatch) {
          req.nsccForceFallback = true;
          pathPart = forceMatch[1];
          continue;
        }
        const modelMatch = pathPart.match(/^\/m\/([^/]+)(\/.*)$/);
        if (modelMatch) {
          req.nsccSessionModel = decodeURIComponent(modelMatch[1]);
          pathPart = modelMatch[2];
          continue;
        }
        break;
      }
      req.url = pathPart;
      next();
    });
    this.setupRoutes();
  }

  private setupRoutes() {
    const buildMtime = (() => {
      try {
        return Math.floor(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs);
      } catch {
        return 0;
      }
    })();

    // Health check
    this.app.get('/health', (_req: Request, res: Response) => {
      res.json({ status: 'ok', proxy: 'nscc', buildMtime });
    });

    // Local command execution endpoint for Claude Code native type:"local" plugin (/proxy-model, /proxy-account)
    this.app.post('/nscc/command', async (req: SessionRequest, res: Response) => {
      const config = ConfigManager.loadConfig();
      const sessionId = req.nsccSessionId || req.body?.sessionId || 'default';
      const initialSessionModel = req.nsccSessionModel || req.body?.sessionModel;
      const activeFallbackModel = this.sessionModels.get(sessionId) || initialSessionModel || config.fallback.model;
      const command = String(req.body?.command || '').trim();
      const args = String(req.body?.args || '').trim();

      if (req.body?.list === true) {
        if (command === 'proxy-model') {
          res.json(await this.slashCommands.listProxyModels(sessionId, activeFallbackModel, config));
          return;
        }
        if (command === 'proxy-account') {
          res.json(this.slashCommands.listProxyAccounts(sessionId));
          return;
        }
      }

      if (command === 'proxy-model') {
        const text = await this.slashCommands.executeProxyModel(args, sessionId, activeFallbackModel, config, true);
        res.json({ text });
        return;
      }
      if (command === 'proxy-force') {
        res.json({ text: this.slashCommands.executeProxyForce(args, sessionId, config) });
        return;
      }
      if (command === 'proxy-account') {
        const text = this.slashCommands.executeProxyAccount(args, true, sessionId);
        res.json({ text });
        return;
      }
      res.status(400).json({ error: `Unknown nscc command: ${command}` });
    });

    // Handle Anthropic Messages API
    this.app.post(['/v1/messages', '/messages'], async (req: SessionRequest, res: Response) => {
      const startTime = Date.now();
      const config = ConfigManager.loadConfig();
      const sessionId = req.nsccSessionId || 'default';
      const initialSessionModel = req.nsccSessionModel;
      const clientModel = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
      if (clientModel && !/^claude-/i.test(clientModel)) {
        if (this.lastClientModels.get(sessionId) !== clientModel) {
          this.lastClientModels.set(sessionId, clientModel);
          this.sessionModels.set(sessionId, clientModel);
        }
      } else if (clientModel && /^claude-/i.test(clientModel) && req.body?.stream && this.lastClientModels.has(sessionId)) {
        // User switched back from a custom /model picker entry to a built-in Claude model
        this.lastClientModels.delete(sessionId);
        this.sessionModels.delete(sessionId);
      }
      const activeFallbackModel = this.sessionModels.get(sessionId) || initialSessionModel || config.fallback.model;
      const isVerbose = config.proxy.verbose;

      const lastUserMsg = Array.isArray(req.body.messages)
        ? req.body.messages.filter((m: any) => m.role === 'user').slice(-1)[0]
        : null;
      let userPromptSnippet = '';
      if (lastUserMsg) {
        if (typeof lastUserMsg.content === 'string') {
          userPromptSnippet = lastUserMsg.content;
        } else if (Array.isArray(lastUserMsg.content)) {
          userPromptSnippet = lastUserMsg.content
            .map((b: any) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? `[Tool Result: ${typeof b.content === 'string' ? b.content.slice(0, 100) : 'output'}]` : ''))
            .join(' ');
        }
      }

      Logger.log(`📥 Received POST /v1/messages | model: ${req.body.model} | stream: ${!!req.body.stream} | prompt: "${userPromptSnippet.slice(0, 120)}"`, isVerbose);

      const isInternalQuotaProbe = userPromptSnippet.trim() === 'quota';

      // Fast HTTP 404 Intercept for Claude Code internal SUGGESTION MODE so it never stops main tool turns
      if (userPromptSnippet.includes('[SUGGESTION MODE')) {
        Logger.log('💡 [SUGGESTION MODE] Intercepted — returning HTTP 404 to preserve active tool loop');
        res.status(404).json({
          error: {
            type: 'not_found_error',
            message: 'Suggestion mode is disabled in nscc proxy to ensure continuous tool execution.',
          },
        });
        return;
      }

      // Intercept /proxy-model and /proxy-account slash commands sent from inside Claude Code chat
      const proxyModelArg = this.slashCommands.extractCommandArg(lastUserMsg, 'proxy-model');
      if (proxyModelArg !== null) {
        await this.slashCommands.handleProxyModel(req, res, proxyModelArg, sessionId, activeFallbackModel, config);
        return;
      }

      const proxyForceArg = this.slashCommands.extractCommandArg(lastUserMsg, 'proxy-force');
      if (proxyForceArg !== null) {
        this.slashCommands.handleProxyForce(req, res, proxyForceArg, sessionId, config);
        return;
      }

      const proxyAccountArg = this.slashCommands.extractCommandArg(lastUserMsg, 'proxy-account');
      if (proxyAccountArg !== null) {
        this.slashCommands.handleProxyAccount(req, res, proxyAccountArg, sessionId);
        return;
      }

      // Strip any prior /proxy-model, /proxy-account turns and thinking blocks from conversation history
      // so they never enter subsequent turns' context.
      if (Array.isArray(req.body.messages)) {
        req.body.messages = this.slashCommands.sanitizeConversationHistory(req.body.messages);
        const norm = this.slashCommands.normalizeSystemMessages(req.body.messages);
        if (norm.folded) {
          req.body.messages = norm.messages;
          Logger.log(`🧩 [session ${sessionId}] folded ${norm.folded} mid-conversation system message(s) into user turns`);
        }
      }

      // Check if Direct Fallback Mode is forced (per-session via -f or globally in config)
      // Every Claude account switched off by the user: do not touch Anthropic at all (not even with the CLI's own login).
      const poolOff = AccountManager.allDisabled();
      const isForceFallback = Boolean(req.nsccForceFallback || config.fallback.forceFallback || this.forcedSessions.has(sessionId) || poolOff);

      if (!isForceFallback) {
        // 1. Try Primary Upstream (Anthropic Direct API, with auto account rotation on rate limit / auth expiry)
        try {
          let currentAccount = AccountManager.resolveForSession(this.sessionAccounts.get(sessionId));
          let upstreamResponse = await this.forwardToAnthropic(req, currentAccount?.token);

          if (upstreamResponse.ok) {
            Logger.log(`Upstream Anthropic HTTP ${upstreamResponse.status} OK (${Date.now() - startTime}ms)${currentAccount ? ` [account: ${currentAccount.name}]` : ''}`, isVerbose);
            this.noteLimits(currentAccount?.name, upstreamResponse);
            await this.relayAnthropicResponse(req, res, upstreamResponse, 'Anthropic');
            return;
          }

          if (isInternalQuotaProbe) {
            Logger.log(`ℹ️ [quota-probe] Anthropic returned HTTP ${upstreamResponse.status} for the internal probe — relaying as-is, not treated as a real rate limit`);
            res.status(upstreamResponse.status);
            for (const [key, val] of upstreamResponse.headers.entries()) {
              if (key.toLowerCase() !== 'content-encoding' && key.toLowerCase() !== 'content-length') {
                res.setHeader(key, val);
              }
            }
            try {
              const data = await upstreamResponse.json();
              res.json(data);
            } catch {
              res.end();
            }
            return;
          }

          if (ROTATABLE_STATUS_CODES.has(upstreamResponse.status)) {
            let rateLimitBody = '';
            try { rateLimitBody = (await upstreamResponse.clone().text()).slice(0, 400); } catch {}
            const rlHeaders: Record<string, string> = {};
            for (const [key, val] of upstreamResponse.headers.entries()) {
              if (key.toLowerCase().startsWith('anthropic-ratelimit') || key.toLowerCase() === 'retry-after') {
                rlHeaders[key] = val;
              }
            }
            Logger.log(`⚠️ Anthropic returned HTTP ${upstreamResponse.status}${currentAccount ? ` on "${currentAccount.name}"` : ''}! Body: ${rateLimitBody} | Headers: ${JSON.stringify(rlHeaders)}`);

            while (currentAccount) {
              const lim = AccountManager.parseLimits((n) => upstreamResponse.headers.get(n));
              if (lim) AccountManager.recordLimits(currentAccount.name, lim);
              // the window that actually rejected us decides when the account is usable again
              const blocked = [lim?.fiveHour, lim?.sevenDay].filter((w) => w && (w.status === 'rejected' || w.pct >= 100)).map((w) => w!.resetAt);
              const nextAccount = AccountManager.markRateLimitedAndRotate(
                currentAccount.name,
                upstreamResponse.headers.get('retry-after'),
                Date.now(),
                sessionId === 'default',
                blocked.length ? Math.max(...blocked) : undefined
              );
              if (!nextAccount) {
                Logger.log('⚠️ All configured Claude accounts are unavailable — falling back to fallback provider');
                break;
              }

              if (sessionId !== 'default') this.sessionAccounts.set(sessionId, nextAccount.name);
              Logger.log(`🔄 Auto-switching Claude account "${currentAccount.name}" -> "${nextAccount.name}" without exiting session...`);
              Logger.notify('nscc Account Switch', `Switched to Claude account: ${nextAccount.name}`);

              upstreamResponse = await this.forwardToAnthropic(req, nextAccount.token);
              this.noteLimits(nextAccount.name, upstreamResponse);
              if (upstreamResponse.ok) {
                Logger.log(`✅ Rotated Claude account "${nextAccount.name}" succeeded (HTTP ${upstreamResponse.status})`);
                await this.relayAnthropicResponse(req, res, upstreamResponse, `Rotated account "${nextAccount.name}"`);
                return;
              }

              if (!ROTATABLE_STATUS_CODES.has(upstreamResponse.status)) {
                let errBody = '';
                try { errBody = (await upstreamResponse.text()).slice(0, 300); } catch {}
                Logger.log(`⚠️ Rotated account "${nextAccount.name}" returned HTTP ${upstreamResponse.status} — falling back: ${errBody}`);
                break;
              }

              currentAccount = nextAccount;
            }
          } else if (!upstreamResponse.ok) {
            let fullBody = '';
            try { fullBody = await upstreamResponse.text(); } catch {}
            const errBody = fullBody.slice(0, 300);
            // A malformed/oversized request fails the same way anywhere — relay it instead of hanging on the fallback.
            const structural = upstreamResponse.status === 400 && /"message":"(messages\.\d+:|prompt is too long)/.test(fullBody);
            if (structural) {
              const idx = Number(fullBody.match(/messages\.(\d+):/)?.[1]);
              const msgs: any[] = Array.isArray(req.body?.messages) ? req.body.messages : [];
              const around = Number.isFinite(idx) ? msgs.slice(Math.max(0, idx - 2), idx + 2).map((m, k) => `#${Math.max(0, idx - 2) + k}:${m?.role}`).join(' ') : '';
              Logger.log(`⛔ [session ${sessionId}] Anthropic rejected the request structure (HTTP 400, ${msgs.length} msgs${around ? `, around: ${around}` : ''}) — relaying the error, NOT falling back: ${errBody}`);
              res.status(400).type('application/json').send(fullBody);
              return;
            }
            Logger.log(`⚠️ Anthropic returned unexpected HTTP ${upstreamResponse.status} (not a rate limit) — falling back: ${errBody}`);
          }
        } catch (err: any) {
          Logger.log(`❌ Primary Anthropic request failed: ${err.message} — falling back to fallback provider`);
        }
      }

      // Hard safety net: never write a second (fallback) response on a connection
      // that already has a real Anthropic response started on it.
      if (res.headersSent) {
        Logger.log('⚠️ Response already started to client — aborting before fallback to avoid corrupting the stream');
        if (!res.writableEnded) res.end();
        return;
      }

      // 2. Fallback / Direct Mode to OpenAI-compatible endpoint (e.g. 9Router / OpenRouter / DeepSeek)
      const isLocalEndpoint = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(config.fallback.baseUrl.trim());
      const effectiveApiKey = config.fallback.apiKey || (isLocalEndpoint ? '9router-local' : '');

      if (!config.fallback.enabled || !effectiveApiKey) {
        Logger.log('❌ Rate limited / Force Fallback active on Anthropic and no fallback API Key configured in ~/.nscc/config.json!');
        Logger.notify('nscc Alert', 'Fallback active & API key is missing.');
        res.status(429).json({
          error: {
            type: 'rate_limit_error',
            message: poolOff
              ? 'Semua akun Claude dinonaktifkan dan fallback belum diatur. Aktifkan satu akun: nscc account enable <nama> (atau di nscc web → Akun & Model).'
              : 'Fallback target active but no API key configured. Please run: nscc config -k <key>',
          },
        });
        return;
      }

      const providerName = config.fallback.provider.toUpperCase();
      const normalizedBaseUrl = normalizeOpenAIBaseUrl(config.fallback.baseUrl);
      const hasSessionOverride = this.sessionModels.has(sessionId) || Boolean(initialSessionModel);
      if (isForceFallback) {
        Logger.log(`🔀 [Force Fallback${poolOff ? ': semua akun Claude nonaktif' : ''}] Routing directly to ${providerName} (${normalizedBaseUrl}) with model: ${activeFallbackModel}${hasSessionOverride ? ' (session override)' : ''}`);
      } else {
        Logger.log(`🔀 Switching seamlessly to ${providerName} fallback (${normalizedBaseUrl}) with model: ${activeFallbackModel}${hasSessionOverride ? ' (session override)' : ''}`);
        Logger.notify('nscc Failover', `Switched seamlessly to ${providerName} (${activeFallbackModel})`);
      }

      try {
        const openAIReq = translateAnthropicRequestToOpenAI(
          req.body,
          activeFallbackModel,
          config.fallback.maxTokens
        );

        const targetUrl = `${normalizedBaseUrl}/chat/completions`;

        Logger.log(`⏳ Sending request to ${providerName} (${targetUrl})...`);

        const isNineRouter =
          config.fallback.provider.toLowerCase() === '9router' ||
          normalizedBaseUrl.toLowerCase().includes('9router') ||
          normalizedBaseUrl.includes(':20128');

        const doFetch = async (body: any): Promise<globalThis.Response> => {
          const extraParams = isNineRouter ? { caveman: false } : {};
          return fetch(targetUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${effectiveApiKey}`,
            },
            body: JSON.stringify({ ...body, ...extraParams }),
          });
        };

        let openAIRes: globalThis.Response;
        try {
          openAIRes = await doFetch(openAIReq);
        } catch (fetchErr: any) {
          const detail = fetchErr.cause?.message || fetchErr.message;
          Logger.log(`❌ Could not connect to fallback URL (${targetUrl}): ${detail}`);
          res.status(502).json({
            error: {
              type: 'api_error',
              message: `Could not connect to fallback server at ${config.fallback.baseUrl}: ${detail}`,
            },
          });
          return;
        }

        if (!openAIRes.ok) {
          const errText = await openAIRes.text();
          Logger.log(`❌ Fallback endpoint returned HTTP ${openAIRes.status}: ${errText}`);
          res.status(openAIRes.status).send(errText);
          return;
        }

        if (req.body.stream) {
          const sseStream = new OpenAIToAnthropicSseStream(res, req.body.model);
          sseStream.init();

          const reader = (openAIRes.body as any).getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          readLoop: while (true) {
            const { done, value } = await reader.read();

            if (value) {
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split('\n');
              buffer = lines.pop() || '';

              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith(':')) continue;
                if (trimmed.startsWith('data:')) {
                  const payload = trimmed.slice(5).trim();
                  if (payload === '[DONE]') {
                    sseStream.finish('stop');
                    break readLoop;
                  }
                  try {
                    const chunkJson = JSON.parse(payload);
                    sseStream.processChunk(chunkJson);
                  } catch {
                    // Ignore SSE line parse errors
                  }
                }
              }
            }

            if (done) {
              const trimmedBuf = buffer.trim();
              if (trimmedBuf.startsWith('data:')) {
                const payload = trimmedBuf.slice(5).trim();
                if (payload && payload !== '[DONE]') {
                  try {
                    const chunkJson = JSON.parse(payload);
                    sseStream.processChunk(chunkJson);
                  } catch {}
                }
              }
              sseStream.finish('stop');
              break readLoop;
            }
          }
        } else {
          const rawText = await openAIRes.text();
          const openAIJson = this.parseNonStreamingOpenAIResponse(rawText);
          const anthropicJson = translateOpenAIResponseToAnthropic(openAIJson, req.body.model);
          Logger.log(`🏁 Non-streaming response completed in ${Date.now() - startTime}ms`);
          res.json(anthropicJson);
        }
      } catch (fallbackErr: any) {
        Logger.log(`❌ Fallback error: ${fallbackErr.message}`);
        res.status(500).json({
          error: {
            type: 'api_error',
            message: `Fallback proxy error: ${fallbackErr.message}`,
          },
        });
      }
    });
  }

  private parseNonStreamingOpenAIResponse(rawText: string): any {
    const cleanedText = rawText.replace(/data:\s*\[DONE\]\s*$/, '').trim();
    try {
      return JSON.parse(cleanedText);
    } catch {
      const ssePayloads = cleanedText
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .filter((p) => p && p !== '[DONE]');

      if (ssePayloads.length === 0) {
        throw new Error(`Invalid JSON response from provider: ${cleanedText.slice(0, 100)}`);
      }

      let id = `chatcmpl_${Date.now()}`;
      let content = '';
      let reasoningContent = '';
      let finishReason = 'stop';
      let usage: any = undefined;
      const toolCallsMap = new Map<number, { id: string; type: 'function'; function: { name: string; arguments: string } }>();

      for (const payload of ssePayloads) {
        try {
          const chunk = JSON.parse(payload);
          if (chunk.id) id = chunk.id;
          if (chunk.usage) usage = chunk.usage;
          const choice = chunk.choices?.[0];
          if (!choice) continue;

          if (choice.message) {
            if (choice.message.content) content += choice.message.content;
            if (choice.message.reasoning_content || choice.message.thinking) {
              reasoningContent += choice.message.reasoning_content || choice.message.thinking;
            }
            if (Array.isArray(choice.message.tool_calls)) {
              choice.message.tool_calls.forEach((tc: any, idx: number) => {
                toolCallsMap.set(idx, tc);
              });
            }
          }

          const delta = choice.delta;
          if (delta) {
            if (delta.content) content += delta.content;
            if (delta.reasoning_content || delta.thinking) {
              reasoningContent += delta.reasoning_content || delta.thinking;
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index ?? 0;
                const existing = toolCallsMap.get(idx) || {
                  id: tc.id || `call_${idx}`,
                  type: 'function' as const,
                  function: { name: '', arguments: '' },
                };
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.function.name = tc.function.name;
                if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
                toolCallsMap.set(idx, existing);
              }
            }
          }

          if (choice.finish_reason) finishReason = choice.finish_reason;
        } catch {}
      }

      const message: any = { role: 'assistant', content };
      if (reasoningContent) message.reasoning_content = reasoningContent;
      if (toolCallsMap.size > 0) message.tool_calls = Array.from(toolCallsMap.values());

      return {
        id,
        choices: [{ message, finish_reason: finishReason }],
        usage,
      };
    }
  }

  private static readonly SKIP_FORWARD_HEADERS = new Set([
    'host', 'content-length', 'connection', 'accept-encoding', 'transfer-encoding',
  ]);

  private noteLimits(name: string | undefined, r: globalThis.Response): void {
    if (!name) return;
    try { AccountManager.recordLimits(name, AccountManager.parseLimits((n) => r.headers.get(n))); } catch {}
  }

  private async relayAnthropicResponse(
    req: Request,
    res: Response,
    upstreamResponse: globalThis.Response,
    label: string
  ): Promise<void> {
    res.status(upstreamResponse.status);
    for (const [key, val] of upstreamResponse.headers.entries()) {
      if (key.toLowerCase() !== 'content-encoding' && key.toLowerCase() !== 'content-length') {
        res.setHeader(key, val);
      }
    }

    try {
      if (req.body.stream && upstreamResponse.body) {
        const reader = (upstreamResponse.body as any).getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(value);
        }
        res.end();
      } else {
        const data = await upstreamResponse.json();
        res.json(data);
      }
    } catch (streamErr: any) {
      Logger.log(`❌ ${label} stream failed mid-response (${streamErr.message}) — ending connection instead of appending fallback output`);
      if (!res.writableEnded) res.end();
    }
  }

  private async forwardToAnthropic(req: Request, overrideToken?: string): Promise<globalThis.Response> {
    const headers: Record<string, string> = {};
    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue;
      if (ProxyServer.SKIP_FORWARD_HEADERS.has(key.toLowerCase())) continue;
      headers[key] = Array.isArray(val) ? val.join(', ') : val;
    }
    headers['content-type'] = 'application/json';
    headers['anthropic-version'] = (req.headers['anthropic-version'] as string) || '2023-06-01';

    if (overrideToken) {
      if (overrideToken.startsWith('sk-ant-api')) {
        delete headers['authorization'];
        headers['x-api-key'] = overrideToken;
      } else {
        delete headers['x-api-key'];
        headers['authorization'] = `Bearer ${overrideToken}`;
      }
    }

    return fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify(req.body),
    });
  }

  public listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const tryListen = () => {
        this.server = this.app.listen(port, () => {
          const boundPort = (this.server?.address() as any)?.port ?? port;
          Logger.log(`🚀 Proxy server started successfully on port ${boundPort}`);
          resolve(boundPort);
        }).on('error', (err: any) => {
          if (err.code === 'EADDRINUSE') {
            Logger.log(`⚠️ Port ${port} is occupied. Force-killing stale process...`);
            try {
              execSync(`lsof -ti:${port} -sTCP:LISTEN | xargs kill -9 2>/dev/null || true`);
            } catch {}
            setTimeout(() => {
              tryListen();
            }, 1000);
          } else {
            reject(err);
          }
        });
      };
      tryListen();
    });
  }

  public close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }
}
