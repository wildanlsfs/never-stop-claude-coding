#!/usr/bin/env node
import { Command } from 'commander';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { AccountManager } from '../accounts/manager.js';
import { ConfigManager, PROVIDER_PRESETS, normalizeOpenAIBaseUrl } from '../config/manager.js';
import { ProxyServer } from '../proxy/server.js';
import { Logger } from '../utils/logger.js';
import { UpdateNotifier } from '../utils/update.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '../..');

const program = new Command();

program
  .name('nscc')
  .description('Never Stop Claude Code - Auto-fallback proxy CLI for 9Router/OpenRouter/DeepSeek')
  .version('1.5.0');

function getExpectedProxyBuildMtime(): number {
  try {
    const serverJs = path.join(projectRoot, 'dist/proxy/server.js');
    return Math.floor(fs.statSync(serverJs).mtimeMs);
  } catch {
    return 0;
  }
}

async function isProxyHealthy(port: number, requireCurrentBuild = false): Promise<boolean> {
  try {
    const res = await fetch(`http://localhost:${port}/health`, { signal: AbortSignal.timeout(400) });
    if (!res.ok) return false;
    if (!requireCurrentBuild) return true;
    const data: any = await res.json().catch(() => null);
    const expected = getExpectedProxyBuildMtime();
    if (!expected) return true;
    return data?.buildMtime === expected;
  } catch {
    return false;
  }
}

async function ensureProxyRunning(port: number): Promise<void> {
  if (await isProxyHealthy(port, true)) {
    return;
  }

  const cliPath = path.join(projectRoot, 'dist/cli/index.js');
  const child = spawn(process.execPath, [cliPath, 'proxy', '--port', String(port)], {
    cwd: projectRoot,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  // Wait up to 3 seconds for proxy to start up (ProxyServer.listen kills stale EADDRINUSE listeners)
  for (let i = 0; i < 30; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (await isProxyHealthy(port, true)) {
      return;
    }
  }
}

// Hooks module for the native Claude Code plugin. Without args each command opens Claude Code's own
// AskUserQuestion dialog ($.ui.ask) as a picker; with args it switches directly. The dialog allows
// 2-4 options, so longer lists are paged (3 items + "More"). No backticks or template literals here.
const PLUGIN_REGISTER_JS = String.raw`const PAGE = 3;

async function call($, command, extra) {
  const baseUrl = ((await $.env.get("ANTHROPIC_BASE_URL")) || "http://localhost:3456").replace(/\/+$/, "");
  const res = await $.http.fetch(baseUrl + "/nscc/command", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(Object.assign({ command: command }, extra)),
  });
  return JSON.parse(res.text);
}

async function pick($, title, header, items) {
  const tag = (i) => i.label + (i.active ? " (active)" : "");
  const paged = items.length > 4;
  const size = paged ? PAGE : items.length;
  const pages = Math.ceil(items.length / size);
  let page = 0;
  for (;;) {
    const labels = items.slice(page * size, page * size + size).map(tag);
    if (paged) labels.push("More > (" + (page + 1) + "/" + pages + ")");
    else if (labels.length < 2) labels.push("Cancel");
    const q = title + (paged ? " (page " + (page + 1) + "/" + pages + ")" : "");
    const answer = String(await $.ui.ask(q, { options: labels, header: header })).trim();
    if (answer === "Cancel") return null;
    if (paged && answer === labels[labels.length - 1]) { page = (page + 1) % pages; continue; }
    const hit = items.find((i) => tag(i) === answer);
    return hit ? hit.id : answer;
  }
}

async function runCommand($, e, command, title, header) {
  {
    try {
      const direct = String(e.args || "").trim();
      if (direct) {
        const r = await call($, command, { args: direct });
        return { text: r.text || r.error || "No response from nscc proxy." };
      }
      const list = await call($, command, { list: true });
      if (!list.items || list.items.length === 0) return { text: list.empty || list.error || "Nothing to choose from." };
      let chosen;
      try {
        chosen = await pick($, title, header, list.items);
      } catch (err) {
        return { text: "Cancelled." };
      }
      if (!chosen) return { text: "Cancelled." };
      const r = await call($, command, { args: chosen });
      return { text: r.text || r.error || "No response from nscc proxy." };
    } catch (err) {
      return { text: "Failed to contact nscc proxy: " + (err && err.message ? err.message : String(err)) };
    }
  }
}

async function runProxyModel($, e) {
  return runCommand($, e, "proxy-model", "Switch proxy model for this session?", "Model");
}

async function runProxyAccount($, e) {
  return runCommand($, e, "proxy-account", "Switch active Claude account?", "Account");
}

async function runProxyForce($, e) {
  const direct = String(e.args || "").trim();
  try {
    if (direct) {
      const r = await call($, "proxy-force", { args: direct });
      return { text: r.text || r.error || "No response from nscc proxy." };
    }
    const st = await call($, "proxy-force", { args: "status" });
    const on = /: ON/.test(st.text || "");
    const answer = String(await $.ui.ask((st.text || "") + "\n\nUbah?", { options: [on ? "Kembalikan normal (off)" : "Paksa 9Router (on)", "Batal"], header: "Force" })).trim();
    if (/^Batal|Cancel/.test(answer)) return { text: st.text };
    const r = await call($, "proxy-force", { args: /\(on\)/.test(answer) ? "on" : "off" });
    return { text: r.text || r.error || "No response from nscc proxy." };
  } catch (err) {
    return { text: "Failed to contact nscc proxy: " + (err && err.message ? err.message : String(err)) };
  }
}

export function register(on) {
  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "proxy-model",
      description: "Pick the nscc proxy fallback model for this session",
      argumentHint: "[model_id_or_number]",
      immediate: true,
    });
    await $.command.register({
      name: "proxy-account",
      description: "Pick the active Claude account in nscc without exiting",
      argumentHint: "[account_name_or_number]",
      immediate: true,
    });
    await $.command.register({
      name: "proxy-force",
      description: "Force this session straight to 9Router (on) or restore normal routing (off)",
      argumentHint: "[on|off|status]",
      immediate: true,
    });
    return next(e);
  });

  on("command.run", { command: "proxy-model" }, runProxyModel);
  on("command.run", { command: "proxy-account" }, runProxyAccount);
  on("command.run", { command: "proxy-force" }, runProxyForce);
}
`;

export function ensureClaudeSlashCommands(): void {
  try {
    // 1. Remove legacy markdown prompt commands in ~/.claude/commands/ so they do not shadow
    //    our native type:"local" plugin commands (Claude Code refuses $.command.register if a
    //    user markdown command with the same name exists in ~/.claude/commands/).
    const commandsDir = path.join(os.homedir(), '.claude', 'commands');
    for (const legacyFile of ['proxy-model.md', 'proxy-account.md', 'proxy-force.md']) {
      const p = path.join(commandsDir, legacyFile);
      if (fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
        } catch {}
      }
    }

    // 2. Install/update the native Claude Code plugin at ~/.claude/skills/nscc/
    //    which registers /proxy-model and /proxy-account as true type:"local" commands
    //    (rendered in <local-command-stdout> with shouldQuery:false, never entering chat context).
    const skillPluginDir = path.join(os.homedir(), '.claude', 'skills', 'nscc');
    const manifestDir = path.join(skillPluginDir, '.claude-plugin');
    const hooksDir = path.join(skillPluginDir, 'hooks');

    fs.mkdirSync(manifestDir, { recursive: true });
    fs.mkdirSync(hooksDir, { recursive: true });

    const filesToWrite: Array<{ filePath: string; content: string }> = [
      {
        filePath: path.join(manifestDir, 'plugin.json'),
        content: JSON.stringify(
          {
            name: 'nscc',
            version: '1.6.0',
            description: 'Never Stop Claude Code local commands (/proxy-model, /proxy-account, /proxy-force)',
            author: { name: 'nscc' },
            license: 'MIT',
          },
          null,
          2
        ) + '\n',
      },
      {
        filePath: path.join(hooksDir, 'hooks.json'),
        content: JSON.stringify({ modules: ['./register.js'] }, null, 2) + '\n',
      },
      {
        filePath: path.join(hooksDir, 'register.js'),
        content: PLUGIN_REGISTER_JS,
      },
    ];

    for (const { filePath, content } of filesToWrite) {
      if (fs.existsSync(filePath)) {
        try {
          if (fs.readFileSync(filePath, 'utf-8') === content) continue;
        } catch {}
      }
      fs.writeFileSync(filePath, content, 'utf-8');
    }
  } catch {
    // Non-fatal if ~/.claude is not writable
  }
}

function resolveSessionModel(cliModel?: string): string | undefined {
  if (cliModel?.trim()) return cliModel.trim();
  if (process.env.NSCC_MODEL?.trim()) return process.env.NSCC_MODEL.trim();

  const localConfigPath = path.join(process.cwd(), '.nscc.json');
  if (fs.existsSync(localConfigPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localConfigPath, 'utf-8'));
      const localModel = parsed?.model || parsed?.fallback?.model;
      if (typeof localModel === 'string' && localModel.trim()) {
        return localModel.trim();
      }
    } catch {
      // Ignore malformed project .nscc.json
    }
  }
  return undefined;
}

async function buildModelPickerArgs(
  config: ReturnType<typeof ConfigManager.loadConfig>,
  claudeArgs: string[]
): Promise<string[]> {
  if (claudeArgs.some((a) => a === '--settings' || a.startsWith('--settings='))) {
    return [];
  }
  if (!config.fallback.enabled || !config.fallback.baseUrl) {
    return [];
  }

  try {
    const normalized = normalizeOpenAIBaseUrl(config.fallback.baseUrl);
    const isLocalEndpoint = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(config.fallback.baseUrl.trim());
    const effectiveApiKey = config.fallback.apiKey || (isLocalEndpoint ? '9router-local' : '');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (effectiveApiKey) headers['Authorization'] = `Bearer ${effectiveApiKey}`;

    const res = await fetch(`${normalized}/models`, {
      headers,
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return [];

    const data: any = await res.json();
    const list: any[] = data.data || data.models || (Array.isArray(data) ? data : []);
    const ids = Array.from(
      new Set([
        ...list.map((m: any) => String(m?.id || m?.name || m)).filter(Boolean),
        ...(config.fallback.model ? [config.fallback.model] : []),
      ])
    );

    if (ids.length === 0) return [];

    const providerLabel = config.fallback.provider.toUpperCase();
    const options = ids.map((id) => ({
      model: id,
      label: id,
      description: `${providerLabel} proxy model`,
      behavesAs: 'claude-sonnet-4-6',
    }));

    return ['--settings', JSON.stringify({ modelPicker: { options } })];
  } catch {
    return [];
  }
}

// Default action / run command
program
  .command('run', { isDefault: true })
  .description('Launch Claude Code with silent background proxy and auto-fallback')
  .allowUnknownOption()
  .option('-f, --fallback', 'Force using 9Router/fallback endpoint directly even if limit is not reached')
  .option('-v, --verbose', 'Show proxy status')
  .option('-c, --auto-continue', 'Automatically re-inject "continue" when Claude Code stops mid-task')
  .option('-m, --model <model>', 'Override fallback model for this session only (does not modify global config)')
  .argument('[claudeArgs...]', 'Arguments passed directly to claude')
  .action(async (claudeArgs: string[], options: { fallback?: boolean; verbose?: boolean; autoContinue?: boolean; model?: string }) => {
    // Non-blocking update check
    UpdateNotifier.checkUpdate().catch(() => {});

    const config = ConfigManager.loadConfig();
    const proxyPort = config.proxy.port;

    // Ensure background proxy is running silently
    await ensureProxyRunning(proxyPort);

    const commandToRun = 'claude';
    const sessionId = randomUUID().slice(0, 8);
    const sessionModel = resolveSessionModel(options.model);
    const isSessionForceFallback = Boolean(options.fallback || config.fallback.forceFallback);
    const forcePrefix = options.fallback ? '/f' : '';
    const modelPrefix = sessionModel ? `/m/${encodeURIComponent(sessionModel)}` : '';
    const proxyBaseUrl = `http://localhost:${proxyPort}/s/${sessionId}${forcePrefix}${modelPrefix}`;
    ensureClaudeSlashCommands();
    const modelPickerArgs = await buildModelPickerArgs(config, claudeArgs);
    const effectiveClaudeArgs = [...modelPickerArgs, ...claudeArgs];
    Logger.log(`nscc starting session ${sessionId} on port ${proxyPort} (forceFallback: ${isSessionForceFallback}, launcher: ${commandToRun}, sessionModel: ${sessionModel ?? 'default'}, pickerModels: ${modelPickerArgs.length > 0 ? 'enabled' : 'none'})`);

    const childEnv = {
      ...process.env,
      ANTHROPIC_BASE_URL: proxyBaseUrl,
    };

    if (!options.autoContinue) {
      // Normal mode: pass TTY directly to Claude Code
      if (process.stdin.isTTY && typeof process.stdin.pause === 'function') {
        process.stdin.pause();
      }
      const result = spawnSync(commandToRun, effectiveClaudeArgs, {
        stdio: 'inherit',
        env: childEnv,
      });
      process.exit(result.status ?? 0);
      return;
    }

    // --auto-continue mode: re-launch with "continue" when Claude Code stops mid-task
    console.log('🔁 [nscc] Auto-continue mode enabled. Press Ctrl+C to stop.\n');

    let continueCount = 0;
    const MAX_CONTINUES = 50;

    // First run: normal interactive session
    if (process.stdin.isTTY && typeof process.stdin.pause === 'function') {
      process.stdin.pause();
    }
    let result = spawnSync(commandToRun, effectiveClaudeArgs, {
      stdio: 'inherit',
      env: childEnv,
    });

    // Auto-continue loop: re-run with --print "continue" when Claude Code exits
    while (continueCount < MAX_CONTINUES) {
      // Small delay to avoid hammering the API
      await new Promise((resolve) => setTimeout(resolve, 2000));

      continueCount++;
      Logger.log(`🔁 [auto-continue] Re-launching (attempt ${continueCount}/${MAX_CONTINUES})`);
      console.log(`\n🔁 [nscc] Auto-continuing (${continueCount}/${MAX_CONTINUES})...\n`);

      // Re-launch with --print "continue" in non-interactive mode, then resume interactive
      // First inject "continue" silently
      const continueResult = spawnSync(commandToRun, ['--print', 'continue', '--output-format', 'text', ...claudeArgs.filter(a => !a.startsWith('-p') && a !== '--print')], {
        stdio: 'inherit',
        env: childEnv,
      });

      if (continueResult.status !== 0) {
        console.log('\n⚠️ [nscc] Auto-continue exited with error. Stopping.');
        break;
      }

      result = continueResult;
    }

    process.exit(result?.status ?? 0);
  });

// Status command
program
  .command('status')
  .description('Check nscc status and fallback endpoint configuration')
  .action(async () => {
    await UpdateNotifier.checkUpdate().catch(() => {});

    const config = ConfigManager.loadConfig();
    const proxyRunning = await isProxyHealthy(config.proxy.port);

    console.log('\n📊 Never Stop Claude Code (nscc) Status');
    console.log('====================================');
    console.log(`Version:              v${UpdateNotifier.getLocalVersion()}`);
    console.log(`Proxy Server Running: ${proxyRunning ? '✅ Active (Port ' + config.proxy.port + ')' : '⏹️ Stopped (Auto-starts on nscc)'}`);
    const accountStore = AccountManager.loadStore();
    console.log(`Claude Account Pool:  ${accountStore.accounts.length > 0 ? `✅ ${accountStore.accounts.length} account(s) (active: ${accountStore.activeAccount ?? 'none'})` : 'ℹ️ None (using default Claude CLI login)'}`);
    console.log(`Force Fallback Mode:  ${config.fallback.forceFallback ? '🚨 Enabled (Direct Fallback)' : '⚡ Disabled (Auto on 429)'}`);
    console.log(`Fallback Provider:    ${config.fallback.provider.toUpperCase()}`);
    console.log(`Fallback Enabled:     ${config.fallback.enabled ? '✅ Yes' : '❌ No'}`);
    console.log(`Fallback Base URL:    ${config.fallback.baseUrl}`);
    console.log(`Fallback Model:       ${config.fallback.model}`);
    console.log(`Fallback API Key:     ${config.fallback.apiKey ? '******' + config.fallback.apiKey.slice(-4) : '❌ Not Set'}`);
    console.log(`Config File Path:     ${ConfigManager.getConfigPath()}`);
    console.log(`Proxy Log Path:       ${Logger.getLogPath()}\n`);
  });

// Config command
program
  .command('config')
  .description('Set fallback configuration options or apply provider presets')
  .option('-p, --preset <preset>', `Apply provider preset (${Object.keys(PROVIDER_PRESETS).join(', ')})`)
  .option('-f, --force-fallback <boolean>', 'Force direct fallback mode even if limit is not reached (true/false)')
  .option('-k, --api-key <key>', 'Set fallback API Key')
  .option('-u, --url <url>', 'Set fallback Base URL (e.g. http://localhost:20128/v1 for 9Router)')
  .option('-m, --model <model>', 'Set fallback model name (e.g. claude-3-5-sonnet or deepseek/deepseek-chat)')
  .option('--port <port>', 'Set local proxy port (default: 3456)')
  .option('-v, --verbose <boolean>', 'Enable or disable verbose inline logs (true/false)')
  .action((options) => {
    if (options.preset) {
      try {
        ConfigManager.applyPreset(options.preset);
        console.log(`✅ Applied preset '${options.preset}' successfully!`);
      } catch (err: any) {
        console.error(`❌ ${err.message}`);
        return;
      }
    }

    const updates: any = {};
    if (options.forceFallback !== undefined) {
      const isForce = options.forceFallback === 'true' || options.forceFallback === true;
      updates.fallback = { ...updates.fallback, forceFallback: isForce };
    }
    if (options.apiKey !== undefined) updates.fallback = { ...updates.fallback, apiKey: options.apiKey };
    if (options.url !== undefined) updates.fallback = { ...updates.fallback, baseUrl: options.url };
    if (options.model !== undefined) updates.fallback = { ...updates.fallback, model: options.model };
    if (options.port !== undefined) updates.proxy = { ...updates.proxy, port: parseInt(options.port, 10) };
    if (options.verbose !== undefined) updates.proxy = { ...updates.proxy, verbose: options.verbose === 'true' };

    if (Object.keys(updates).length > 0) {
      ConfigManager.saveConfig(updates);
    }

    const currentConfig = ConfigManager.loadConfig();
    console.log('✅ Configuration saved successfully to', ConfigManager.getConfigPath());
    console.log(JSON.stringify(currentConfig, null, 2));
  });

// Logs command
program
  .command('logs')
  .description('View live proxy logs')
  .option('-f, --follow', 'Follow log output in real-time')
  .action((options) => {
    const logPath = Logger.getLogPath();
    if (!fs.existsSync(logPath)) {
      console.log('📄 Log file does not exist yet. Run `nscc` first to generate logs.');
      return;
    }

    if (options.follow) {
      console.log(`📜 Following live logs from ${logPath} (Press Ctrl+C to exit):\n`);
      const child = spawn('tail', ['-f', logPath], { stdio: 'inherit' });
      process.on('SIGINT', () => {
        child.kill();
        process.exit(0);
      });
    } else {
      const content = fs.readFileSync(logPath, 'utf-8');
      console.log(content || '(Log file is empty)');
    }
  });

// Models command
program
  .command('models')
  .description('List available models from the configured fallback provider (e.g. 9Router / OpenRouter)')
  .option('-s, --set <model>', 'Set and save selected model')
  .action(async (options) => {
    const config = ConfigManager.loadConfig();
    const baseUrl = normalizeOpenAIBaseUrl(config.fallback.baseUrl);
    const apiKey = config.fallback.apiKey;

    if (options.set) {
      ConfigManager.saveConfig({ fallback: { ...config.fallback, model: options.set } });
      console.log(`\n✅ Fallback model set to: '${options.set}'`);
      console.log(`Saved to ${ConfigManager.getConfigPath()}\n`);
      return;
    }

    console.log(`\n🔍 Fetching available models from ${baseUrl}/models...\n`);

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
      }

      const res = await fetch(`${baseUrl}/models`, { headers });
      if (!res.ok) {
        const text = await res.text();
        console.error(`❌ Failed to fetch models (HTTP ${res.status}): ${text}`);
        return;
      }

      const data: any = await res.json();
      const modelsList: any[] = data.data || data.models || (Array.isArray(data) ? data : []);

      if (modelsList.length === 0) {
        console.log('⚠️ No models returned by the provider.');
        return;
      }

      console.log(`📋 Available Models on ${config.fallback.provider.toUpperCase()} (${modelsList.length} total):\n`);
      console.log(`Current Active Model: 🌟 ${config.fallback.model}\n`);
      console.log('--------------------------------------------------------------------------------');
      
      modelsList.forEach((m: any) => {
        const id = m.id || m.name || m;
        const ownedBy = m.owned_by ? ` (by ${m.owned_by})` : '';
        const isCurrent = id === config.fallback.model ? '  👈 [ACTIVE]' : '';
        console.log(`  • ${id}${ownedBy}${isCurrent}`);
      });

      console.log('--------------------------------------------------------------------------------');
      console.log('\n💡 To select a model, run:');
      console.log(`   nscc config -m "<model_id>"   OR   nscc models --set "<model_id>"\n`);
    } catch (err: any) {
      console.error(`❌ Error querying ${baseUrl}/models: ${err.message}`);
    }
  });


// Account pool management command
const accountCmd = program
  .command('account')
  .description('Manage Claude account tokens for seamless mid-session auto-switching');

accountCmd
  .command('add <name>')
  .description('Add or update a Claude account token (via --token or interactive claude setup-token)')
  .option('-t, --token <token>', 'OAuth token (from `claude setup-token`) or Anthropic API key')
  .action(async (name: string, options: { token?: string }) => {
    let token = options.token?.trim() || '';
    if (!token) {
      console.log(`\n🔑 Generating long-lived token for "${name}" via \`claude setup-token\`...`);
      console.log('   Complete the browser login if prompted, then paste the generated token below.\n');
      spawnSync('claude', ['setup-token'], { stdio: 'inherit' });

      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        token = (await rl.question(`Paste token for "${name}": `)).trim();
      } finally {
        rl.close();
      }
    }

    if (!token) {
      console.error('❌ No token provided. Aborted.');
      process.exitCode = 1;
      return;
    }

    const store = AccountManager.addAccount(name, token);
    console.log(`✅ Saved Claude account "${name}" (total: ${store.accounts.length}, active: ${store.activeAccount}).`);
    console.log(`   Stored securely (0600) at ${AccountManager.getStorePath()}`);
  });

accountCmd
  .command('list')
  .description('List registered Claude accounts in the auto-switch pool')
  .action(() => {
    const store = AccountManager.loadStore();
    if (store.accounts.length === 0) {
      console.log('\nℹ️ No Claude accounts registered yet.');
      console.log('   Add one with: nscc account add <name>\n');
      return;
    }

    const now = Date.now();
    console.log(`\n👤 Claude Account Pool (${store.accounts.length} total):\n`);
    for (const acc of store.accounts) {
      const masked = acc.token.length > 8 ? `...${acc.token.slice(-6)}` : '******';
      const active = acc.disabled ? ' ⛔ [DISABLED]' : acc.name === store.activeAccount ? ' 👈 [ACTIVE]' : '';
      const cooldown = acc.cooldownUntil && acc.cooldownUntil > now
        ? ` (cooldown ${Math.ceil((acc.cooldownUntil - now) / 1000)}s)`
        : '';
      console.log(`  • ${acc.name} (${masked})${active}${cooldown}`);
    }
    console.log('');
  });

accountCmd
  .command('use <name>')
  .description('Set the default Claude account for new sessions (use /proxy-account to switch one session)')
  .action((name: string) => {
    try {
      const acc = AccountManager.useAccount(name);
      console.log(`✅ Switched active Claude account to "${acc.name}".`);
    } catch (err: any) {
      console.error(`❌ ${err.message}`);
      process.exitCode = 1;
    }
  });

accountCmd
  .command('disable <name>')
  .description('Switch a Claude account off so it is never used (re-enable with "nscc account enable")')
  .action((name: string) => {
    try {
      const store = AccountManager.setEnabled(name, false);
      const left = store.accounts.filter((a) => !a.disabled).length;
      console.log(`⛔ Disabled "${name}" (enabled accounts left: ${left}, default: ${store.activeAccount ?? 'none'}).`);
      if (left === 0) console.log('   ⚠️  Every account is disabled — requests now go straight to the fallback provider.');
    } catch (err: any) {
      console.error(`❌ ${err.message}`);
      process.exitCode = 1;
    }
  });

accountCmd
  .command('enable <name>')
  .description('Switch a disabled Claude account back on')
  .action((name: string) => {
    try {
      AccountManager.setEnabled(name, true);
      console.log(`✅ Enabled "${name}".`);
    } catch (err: any) {
      console.error(`❌ ${err.message}`);
      process.exitCode = 1;
    }
  });

accountCmd
  .command('remove <name>')
  .description('Remove a Claude account from the pool')
  .action((name: string) => {
    const store = AccountManager.removeAccount(name);
    console.log(`✅ Removed "${name}" (remaining: ${store.accounts.length}, active: ${store.activeAccount ?? 'none'}).`);
  });

// Proxy command (Standalone proxy server)
program
  .command('proxy')
  .description('Run proxy server standalone in background')
  .option('--port <port>', 'Port number')
  .action(async (options) => {
    ensureClaudeSlashCommands();
    const config = ConfigManager.loadConfig();
    const port = options.port ? parseInt(options.port, 10) : config.proxy.port;

    const server = new ProxyServer();
    await server.listen(port);
  });

// Web UI (sessions, files, editor, viewers; reachable from phone via Tailscale)
program
  .command('web')
  .description('Run the nscc web UI (multi-folder sessions, editor, viewers, mobile access)')
  .option('--port <port>', 'Port number', '3457')
  .option('--qr', 'Print a one-time pairing QR code in the terminal (scan with your phone)')
  .option('--open', 'Open the UI as a standalone app window (Chrome app mode)')
  .option('--url <url>', 'Public URL phones should use (default: detected from tailscale serve)')
  .option('--host <host>', 'Bind address (default 127.0.0.1; use `tailscale serve` for remote access)', '127.0.0.1')
  .option('--tunnel <kind>', 'Expose publicly without Tailscale: cloudflare (quick tunnel) or ngrok')
  .option('--tunnel-domain <domain>', 'Fixed public hostname: ngrok static domain, or your own domain for a named Cloudflare tunnel')
  .option('--tunnel-name <name>', 'Named Cloudflare tunnel to run (created with `cloudflared tunnel create`)', 'nscc')
  .action(async (options) => {
    const { startWebServer } = await import('../web/server.js');
    const { token, port, host, createPairing, setPublicUrl } = await startWebServer({ port: parseInt(options.port, 10), host: options.host, publicUrl: options.url });
    console.log(`nscc web: http://${host}:${port}`);
    console.log(`Token: ${token}`);
    let remote = '';
    if (options.tunnel) {
      const kind = String(options.tunnel);
      if (kind !== 'cloudflare' && kind !== 'ngrok') {
        console.error('--tunnel harus cloudflare atau ngrok');
        process.exit(1);
      }
      const args =
        kind === 'cloudflare'
          ? options.tunnelDomain
            ? ['tunnel', '--no-autoupdate', 'run', '--url', `http://127.0.0.1:${port}`, String(options.tunnelName)]
            : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`]
          : ['http', `127.0.0.1:${port}`, '--log', 'stdout', '--log-format', 'logfmt', ...(options.tunnelDomain ? [`--url=${options.tunnelDomain}`] : [])];
      const child = spawn(kind === 'cloudflare' ? 'cloudflared' : 'ngrok', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      child.on('error', (e) => {
        console.error(`Gagal menjalankan ${kind}: ${e.message}. Sudah terpasang?`);
        process.exit(1);
      });
      process.on('exit', () => child.kill());
      remote = kind === 'cloudflare' && options.tunnelDomain ? `https://${String(options.tunnelDomain).replace(/^https?:\/\//, '')}` : await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve(''), 30000);
        const onData = (d: Buffer) => {
          const m = kind === 'cloudflare' ? /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(String(d)) : /url=(https:\/\/\S+)/.exec(String(d));
          if (m) {
            clearTimeout(timer);
            resolve(m[1] ?? m[0]);
          }
        };
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onData);
      });
      if (!remote) console.error('Tunnel belum memberi URL dalam 30 detik.');
      else setPublicUrl(remote);
      child.on('exit', () => {
        console.error('Tunnel berhenti.');
        process.exit(1); // let launchd restart everything
      });
    }
    try {
      if (remote) throw new Error('skip');
      const out = spawnSync('tailscale', ['serve', 'status', '--json'], { encoding: 'utf8', timeout: 4000 }).stdout;
      const web = Object.keys(JSON.parse(out || '{}').Web ?? {})[0];
      if (web) remote = `https://${web.endsWith(':443') ? web.slice(0, -4) : web}`;
    } catch {
      // tailscale not installed or serve not configured
    }
    if (remote) {
      console.log(`Dari HP${options.tunnel ? ` (${options.tunnel})` : ' (Tailscale)'}: ${remote}`);
      console.log(`Login otomatis:      ${remote}/#t=${token}`);
    } else {
      console.log(`Akses dari HP: tailscale serve --bg ${port}`);
    }
    if (options.qr) {
      const p = await createPairing();
      if (!p) console.log('QR: alamat akses HP belum diketahui (atur tailscale serve atau --url).');
      else {
        const QR = (await import('qrcode')).default;
        console.log(await QR.toString(p.url, { type: 'terminal', small: true }));
        console.log('Scan dengan kamera HP. Berlaku 5 menit dan hanya sekali pakai.');
      }
    }
    if (options.open) {
      const local = `http://127.0.0.1:${port}/#t=${token}`;
      const chrome = '/Applications/Google Chrome.app';
      if (process.platform === 'darwin' && fs.existsSync(chrome)) spawn('open', ['-na', 'Google Chrome', '--args', `--app=${local}`], { stdio: 'ignore', detached: true }).unref();
      else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [local], { stdio: 'ignore', detached: true }).unref();
    }
  });

// Run `nscc web` automatically at login (macOS launchd)
const webService = program.command('web-service').description('Manage the launchd agent that keeps `nscc web` running (macOS)');
const SERVICE_LABEL = 'com.nscc.web';
const servicePlist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
const xmlEsc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

webService
  .command('install')
  .description('Install and start the agent')
  .option('--port <port>', 'Port number', '3457')
  .option('--tunnel <kind>', 'cloudflare or ngrok: expose publicly without Tailscale')
  .option('--tunnel-domain <domain>', 'Fixed public hostname (ngrok static domain or your domain for a named Cloudflare tunnel)')
  .option('--tunnel-name <name>', 'Named Cloudflare tunnel (default nscc)', 'nscc')
  .action((options) => {
    if (process.platform !== 'darwin') {
      console.error('web-service hanya untuk macOS (launchd).');
      process.exit(1);
    }
    const cliPath = path.join(projectRoot, 'dist/cli/index.js');
    if (!fs.existsSync(cliPath)) {
      console.error('dist/ belum ada. Jalankan `npm run build` dulu.');
      process.exit(1);
    }
    // launchd starts with a minimal PATH; make sure tmux, claude and node resolve.
    const pathEnv = Array.from(new Set([path.dirname(process.execPath), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', ...(process.env.PATH ?? '').split(':')])).filter(Boolean).join(':');
    const logFile = path.join(os.homedir(), '.nscc', 'web.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.mkdirSync(path.dirname(servicePlist), { recursive: true });
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${xmlEsc(process.execPath)}</string><string>${xmlEsc(cliPath)}</string>
    <string>web</string><string>--port</string><string>${xmlEsc(String(options.port))}</string>${options.tunnel ? `<string>--tunnel</string><string>${xmlEsc(String(options.tunnel))}</string>` : ''}${options.tunnelDomain ? `<string>--tunnel-domain</string><string>${xmlEsc(String(options.tunnelDomain))}</string>` : ''}${options.tunnelDomain && options.tunnel === 'cloudflare' ? `<string>--tunnel-name</string><string>${xmlEsc(String(options.tunnelName))}</string>` : ''}
  </array>
  <key>WorkingDirectory</key><string>${xmlEsc(os.homedir())}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xmlEsc(pathEnv)}</string><key>HOME</key><string>${xmlEsc(os.homedir())}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xmlEsc(logFile)}</string>
  <key>StandardErrorPath</key><string>${xmlEsc(logFile)}</string>
</dict></plist>
`;
    fs.writeFileSync(servicePlist, plist);
    const uid = String(process.getuid?.() ?? 501);
    spawnSync('launchctl', ['bootout', `gui/${uid}/${SERVICE_LABEL}`], { stdio: 'ignore' });
    const r = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, servicePlist], { encoding: 'utf8' });
    if (r.status !== 0) {
      console.error(`Gagal memuat agent: ${r.stderr || r.stdout}`);
      process.exit(1);
    }
    console.log(`✅ Terpasang: ${servicePlist}`);
    console.log(`   nscc web akan hidup otomatis saat login. Log: ${logFile}`);
    console.log('   Catatan: Mac yang tidur tetap menghentikan akses dari HP (gunakan `caffeinate` atau atur Energy).');
  });

webService
  .command('uninstall')
  .description('Stop and remove the agent')
  .action(() => {
    const uid = String(process.getuid?.() ?? 501);
    spawnSync('launchctl', ['bootout', `gui/${uid}/${SERVICE_LABEL}`], { stdio: 'ignore' });
    if (fs.existsSync(servicePlist)) fs.unlinkSync(servicePlist);
    console.log('✅ Agent dihapus.');
  });

webService
  .command('status')
  .description('Show whether the agent is loaded')
  .action(() => {
    const uid = String(process.getuid?.() ?? 501);
    const r = spawnSync('launchctl', ['print', `gui/${uid}/${SERVICE_LABEL}`], { encoding: 'utf8' });
    if (r.status !== 0) return console.log('Tidak terpasang.');
    const state = /state = (\w+)/.exec(r.stdout)?.[1] ?? '?';
    const pid = /pid = (\d+)/.exec(r.stdout)?.[1];
    console.log(`Terpasang. state=${state}${pid ? ` pid=${pid}` : ''}`);
  });

program.parse(process.argv);
