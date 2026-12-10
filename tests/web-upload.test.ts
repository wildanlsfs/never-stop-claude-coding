import { describe, expect, it } from 'vitest';
import { safeUploadName } from '../src/web/sessions.js';

describe('safeUploadName', () => {
  it('strips path components and unsafe characters', () => {
    expect(safeUploadName('../../etc/passwd')).toBe('passwd');
    expect(safeUploadName('tes layar (1).png')).toBe('tes_layar_1_.png');
  });
  it('drops leading dots and falls back for empty names', () => {
    expect(safeUploadName('.hidden')).toBe('hidden');
    expect(safeUploadName('')).toBe('file');
    expect(safeUploadName('///')).toBe('file');
  });
  it('limits very long names, keeping the extension', () => {
    const n = safeUploadName('a'.repeat(300) + '.png');
    expect(n.length).toBeLessThanOrEqual(80);
    expect(n.endsWith('.png')).toBe(true);
  });
});
