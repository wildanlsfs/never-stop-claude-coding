import crypto from 'node:crypto';

export type PairStatus = { state: 'waiting'; expires: number } | { state: 'paired'; deviceName: string } | { state: 'expired' };

interface Entry {
  id: string;
  code: string;
  expires: number;
  used: boolean;
  deviceName?: string;
}

const rand = (n: number) => crypto.randomBytes(n).toString('hex');

/** One-time pairing codes (shown as QR). A code works once and expires after `ttlMs`. */
export class Pairings {
  private byCode = new Map<string, Entry>();
  private byId = new Map<string, Entry>();

  constructor(
    private ttlMs = 5 * 60_000,
    private now: () => number = () => Date.now(),
  ) {}

  create(): { id: string; code: string; expires: number } {
    this.sweep();
    const e: Entry = { id: rand(8), code: rand(24), expires: this.now() + this.ttlMs, used: false };
    this.byCode.set(e.code, e);
    this.byId.set(e.id, e);
    return { id: e.id, code: e.code, expires: e.expires };
  }

  /** Returns true exactly once per valid, unexpired code. */
  consume(code: string, deviceName: string): boolean {
    const e = this.byCode.get(code);
    if (!e || e.used || this.now() > e.expires) return false;
    e.used = true;
    e.deviceName = deviceName;
    return true;
  }

  status(id: string): PairStatus {
    const e = this.byId.get(id);
    if (!e) return { state: 'expired' };
    if (e.used) return { state: 'paired', deviceName: e.deviceName ?? '' };
    if (this.now() > e.expires) return { state: 'expired' };
    return { state: 'waiting', expires: e.expires };
  }

  private sweep() {
    const cutoff = this.now() - 10 * 60_000;
    for (const [code, e] of this.byCode) {
      if (e.expires < cutoff) {
        this.byCode.delete(code);
        this.byId.delete(e.id);
      }
    }
  }
}

export function deviceNameFromUA(ua: string): string {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Perangkat';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\/|CriOS\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return br ? `${os} · ${br}` : os;
}
