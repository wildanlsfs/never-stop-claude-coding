import { describe, it, expect } from 'vitest';
import { SlashCommandHandler } from '../src/proxy/slash-commands.js';

const h = new SlashCommandHandler(new Map());

describe('normalizeSystemMessages', () => {
  it('folds a mid-conversation system message into the next user turn, keeping tool_result first', () => {
    const r = h.normalizeSystemMessages([
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'x' },
      { role: 'system', content: [{ type: 'text', text: 'Env update' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }, { type: 'text', text: 'hi' }] },
    ]);
    expect(r.folded).toBe(1);
    expect(r.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);
    const types = r.messages[2].content.map((b: any) => b.type);
    expect(types).toEqual(['tool_result', 'text', 'text']);
    expect(r.messages[2].content[1].text).toContain('<system-reminder>');
  });

  it('leaves a trailing system message and request without system messages untouched', () => {
    const a = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'system', content: 'last' }];
    expect(h.normalizeSystemMessages(a).folded).toBe(0);
    const b = [{ role: 'user', content: 'a' }];
    expect(h.normalizeSystemMessages(b).messages).toBe(b);
  });
});
