import { describe, expect, it } from 'vitest';
import { Pairings, deviceNameFromUA } from '../src/web/pairing.js';

describe('Pairings', () => {
  it('accepts a code exactly once', () => {
    const p = new Pairings();
    const { code, id } = p.create();
    expect(p.status(id).state).toBe('waiting');
    expect(p.consume(code, 'iPhone')).toBe(true);
    expect(p.consume(code, 'iPhone')).toBe(false);
    expect(p.status(id)).toEqual({ state: 'paired', deviceName: 'iPhone' });
  });

  it('rejects unknown codes', () => {
    expect(new Pairings().consume('nope', 'x')).toBe(false);
  });

  it('expires after the ttl', () => {
    let t = 1000;
    const p = new Pairings(5000, () => t);
    const { code, id } = p.create();
    t += 5001;
    expect(p.status(id).state).toBe('expired');
    expect(p.consume(code, 'x')).toBe(false);
  });

  it('issues distinct codes', () => {
    const p = new Pairings();
    expect(p.create().code).not.toBe(p.create().code);
  });
});

describe('deviceNameFromUA', () => {
  it('names common devices', () => {
    expect(deviceNameFromUA('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit Version/17 Mobile Safari/604.1')).toBe('iPhone · Safari');
    expect(deviceNameFromUA('Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537')).toBe('Android · Chrome');
    expect(deviceNameFromUA('')).toBe('Perangkat');
  });
});
