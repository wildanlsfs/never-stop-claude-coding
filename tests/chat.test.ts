import { describe, it, expect } from 'vitest';
import { simplify } from '../src/web/sessions.js';

const line = (thinkingDisplay: string | undefined, thinking: string) => ({ type: 'assistant', uuid: 'u1', thinkingDisplay, message: { content: [{ type: 'thinking', thinking, signature: 'x' }] } });

describe('chat: kabar kemajuan', () => {
  it('tampil bila bertanda updates, pemikiran biasa tetap tersembunyi', () => {
    expect(simplify(line('updates', 'Masih memperbaiki ekor naga.\n\n'))?.blocks).toEqual([{ t: 'text', text: 'Masih memperbaiki ekor naga.' }]);
    expect(simplify(line('updates', ''))).toBeNull();
    expect(simplify(line(undefined, 'pemikiran internal'))).toBeNull();
  });
});
