import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ClaudeAccount {
  name: string;
  token: string;
  addedAt: string;
  /** Former names: sessions pinned to an old name keep following the account after a rename. */
  aliases?: string[];
  cooldownUntil?: number;
  /** Switched off by the user: never selected, never rotated to, until re-enabled. */
  disabled?: boolean;
  /** Last limit snapshot seen in Anthropic response headers (percent 0-100, reset = epoch ms). */
  limits?: AccountLimits;
}

export interface AccountLimits {
  fiveHour?: { pct: number; resetAt: number; status?: string };
  sevenDay?: { pct: number; resetAt: number; status?: string };
  updatedAt: number;
}

export interface AccountsStore {
  activeAccount?: string;
  accounts: ClaudeAccount[];
}

const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes

export class AccountManager {
  public static getStorePath(): string {
    return path.join(os.homedir(), '.nscc', 'accounts.json');
  }

  public static loadStore(): AccountsStore {
    const storePath = this.getStorePath();
    if (!fs.existsSync(storePath)) {
      return { accounts: [] };
    }
    try {
      const raw = fs.readFileSync(storePath, 'utf-8');
      const parsed = JSON.parse(raw);
      const accounts: ClaudeAccount[] = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
      return {
        activeAccount: typeof parsed?.activeAccount === 'string' ? parsed.activeAccount : undefined,
        accounts,
      };
    } catch {
      return { accounts: [] };
    }
  }

  public static saveStore(store: AccountsStore): void {
    const storePath = this.getStorePath();
    const dir = path.dirname(storePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(storePath, JSON.stringify(store, null, 2), { encoding: 'utf-8', mode: 0o600 });
  }

  public static addAccount(name: string, token: string): AccountsStore {
    const cleanName = name.trim();
    const cleanToken = token.trim();
    if (!cleanName) throw new Error('Account name cannot be empty.');
    if (!cleanToken) throw new Error('Token cannot be empty.');

    const store = this.loadStore();
    const existing = store.accounts.find((a) => a.name === cleanName);
    if (existing) {
      existing.token = cleanToken;
      existing.cooldownUntil = undefined;
    } else {
      store.accounts.push({
        name: cleanName,
        token: cleanToken,
        addedAt: new Date().toISOString(),
      });
    }

    if (!store.activeAccount) {
      store.activeAccount = cleanName;
    }

    this.saveStore(store);
    return store;
  }

  public static renameAccount(name: string, newName: string): AccountsStore {
    const clean = newName.trim();
    if (!clean) throw new Error('Account name cannot be empty.');
    const store = this.loadStore();
    const target = store.accounts.find((a) => a.name === name);
    if (!target) throw new Error(`Account "${name}" not found.`);
    if (clean === name) return store;
    if (store.accounts.some((a) => a.name === clean)) throw new Error(`Account "${clean}" already exists.`);
    target.aliases = [...new Set([...(target.aliases ?? []), name])].filter((n) => n !== clean);
    target.name = clean;
    if (store.activeAccount === name) store.activeAccount = clean;
    this.saveStore(store);
    return store;
  }

  /** True when accounts exist but every one is switched off (Claude must not be used at all). */
  public static allDisabled(): boolean {
    const { accounts } = this.loadStore();
    return accounts.length > 0 && accounts.every((a) => a.disabled);
  }

  /** Switch an account off/on. Switching off the default moves the default to the next enabled account. */
  public static setEnabled(name: string, enabled: boolean): AccountsStore {
    const store = this.loadStore();
    const target = store.accounts.find((a) => a.name === name);
    if (!target) throw new Error(`Account "${name}" not found.`);
    target.disabled = enabled ? undefined : true;
    if (!enabled && store.activeAccount === name) {
      store.activeAccount = store.accounts.find((a) => !a.disabled)?.name;
    } else if (enabled && !store.activeAccount) {
      store.activeAccount = name;
    }
    this.saveStore(store);
    return store;
  }

  public static removeAccount(name: string): AccountsStore {
    const store = this.loadStore();
    store.accounts = store.accounts.filter((a) => a.name !== name);
    if (store.activeAccount === name) {
      store.activeAccount = (store.accounts.find((a) => !a.disabled) ?? store.accounts[0])?.name;
    }
    this.saveStore(store);
    return store;
  }

  /**
   * Selects an account (clearing its cooldown). With `setGlobalDefault` (default) it also becomes the
   * default account for new/unpinned sessions; pass false to pick it for a single session only.
   */
  public static useAccount(name: string, setGlobalDefault = true): ClaudeAccount {
    const store = this.loadStore();
    const target = store.accounts.find((a) => a.name === name);
    if (!target) {
      throw new Error(`Account "${name}" not found.`);
    }
    if (target.disabled) {
      throw new Error(`Account "${name}" is disabled. Enable it first: nscc account enable ${name}`);
    }
    target.cooldownUntil = undefined;
    if (setGlobalDefault) store.activeAccount = target.name;
    this.saveStore(store);
    return target;
  }

  /** The account a session should use: its own pick if still available, otherwise the global default. */
  public static resolveForSession(sessionAccount?: string, now = Date.now()): ClaudeAccount | undefined {
    if (sessionAccount) {
      const { accounts } = this.loadStore();
      const pinned = accounts.find((a) => a.name === sessionAccount) ?? accounts.find((a) => a.aliases?.includes(sessionAccount));
      if (pinned && !pinned.disabled && (!pinned.cooldownUntil || pinned.cooldownUntil <= now)) return pinned;
    }
    return this.getActiveAccount(now);
  }

  public static getActiveAccount(now = Date.now()): ClaudeAccount | undefined {
    const store = this.loadStore();
    if (store.accounts.length === 0) return undefined;

    const isAvailable = (a: ClaudeAccount) => !a.disabled && (!a.cooldownUntil || a.cooldownUntil <= now);

    if (store.activeAccount) {
      const current = store.accounts.find((a) => a.name === store.activeAccount);
      if (current && isAvailable(current)) {
        return current;
      }
    }

    const fallback = store.accounts.find(isAvailable);
    if (fallback) {
      store.activeAccount = fallback.name;
      this.saveStore(store);
      return fallback;
    }

    return undefined;
  }

  /** Parse `anthropic-ratelimit-unified-*` headers into a limit snapshot (undefined if none present). */
  public static parseLimits(get: (name: string) => string | null | undefined, now = Date.now()): AccountLimits | undefined {
    const part = (k: '5h' | '7d') => {
      const util = Number(get(`anthropic-ratelimit-unified-${k}-utilization`));
      const reset = Number(get(`anthropic-ratelimit-unified-${k}-reset`));
      if (!Number.isFinite(util) || !Number.isFinite(reset) || !get(`anthropic-ratelimit-unified-${k}-utilization`)) return undefined;
      return { pct: Math.round(util * 100), resetAt: reset * 1000, status: get(`anthropic-ratelimit-unified-${k}-status`) || undefined };
    };
    const fiveHour = part('5h');
    const sevenDay = part('7d');
    if (!fiveHour && !sevenDay) return undefined;
    return { fiveHour, sevenDay, updatedAt: now };
  }

  /** Remember the latest limits for an account (cheap no-op when nothing changed). */
  public static recordLimits(name: string, limits?: AccountLimits): void {
    if (!limits) return;
    const store = this.loadStore();
    const acc = store.accounts.find((a) => a.name === name);
    if (!acc) return;
    acc.limits = limits;
    this.saveStore(store);
  }

  public static markRateLimitedAndRotate(
    currentName: string,
    retryAfterHeader?: string | null,
    now = Date.now(),
    setGlobalDefault = true,
    resetAtMs?: number
  ): ClaudeAccount | null {
    const store = this.loadStore();
    const currentIdx = store.accounts.findIndex((a) => a.name === currentName);
    if (currentIdx === -1) return null;

    let cooldownMs = DEFAULT_COOLDOWN_MS;
    if (retryAfterHeader) {
      const seconds = Number(retryAfterHeader);
      if (Number.isFinite(seconds) && seconds > 0) {
        cooldownMs = seconds * 1000;
      }
    }

    // Prefer the real reset time reported by Anthropic over the generic default.
    if (!retryAfterHeader && resetAtMs && resetAtMs > now) cooldownMs = resetAtMs - now;
    store.accounts[currentIdx].cooldownUntil = now + cooldownMs;

    const total = store.accounts.length;
    for (let offset = 1; offset < total; offset++) {
      const candidate = store.accounts[(currentIdx + offset) % total];
      if (!candidate.disabled && (!candidate.cooldownUntil || candidate.cooldownUntil <= now)) {
        if (setGlobalDefault) store.activeAccount = candidate.name;
        this.saveStore(store);
        return candidate;
      }
    }

    this.saveStore(store);
    return null;
  }
}
