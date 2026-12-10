import { describe, expect, it } from 'vitest';
import { extractText, makeSnippet, parseQuery } from '../src/web/search.js';

const line = (o: object) => JSON.stringify(o);

describe('extractText', () => {
  it('reads user string content and assistant text parts, ignoring tool blocks', () => {
    expect(extractText(line({ type: 'user', cwd: '/a', message: { content: 'halo dunia' } }))).toEqual({ role: 'user', text: 'halo dunia', cwd: '/a' });
    const a = extractText(line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }, { type: 'text', text: 'selesai' }] } }));
    expect(a?.text).toBe('selesai');
  });
  it('skips tool results, system reminders, sidechains and non-message lines', () => {
    expect(extractText(line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }))).toBeNull();
    expect(extractText(line({ type: 'user', message: { content: '<system-reminder>x</system-reminder>' } }))).toBeNull();
    expect(extractText(line({ type: 'user', isSidechain: true, message: { content: 'x' } }))).toBeNull();
    expect(extractText(line({ type: 'attachment' }))).toBeNull();
    expect(extractText('bukan json "type":"user"')).toBeNull();
  });
});

describe('query and snippet', () => {
  it('splits and drops one-letter terms', () => {
    expect(parseQuery('  Foo  a bar ')).toEqual(['foo', 'bar']);
  });
  it('builds a snippet around the first match', () => {
    const s = makeSnippet('x'.repeat(200) + ' kata kunci di sini ' + 'y'.repeat(200), ['kunci']);
    expect(s).toContain('kunci');
    expect(s.startsWith('…')).toBe(true);
  });
});
