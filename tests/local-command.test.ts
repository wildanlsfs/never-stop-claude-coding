import { describe, it, expect } from 'vitest';
import { simplify } from '../src/web/sessions.js';

describe('local slash commands in chat', () => {
  it('shows the command as a user line and its output as a local block', () => {
    const cmd = simplify({ type: 'system', subtype: 'local_command', uuid: 'a', timestamp: 't', content: '<command-name>/proxy-force</command-name>\n<command-message>proxy-force</command-message>\n<command-args>on</command-args>' });
    expect(cmd?.role).toBe('user');
    expect(cmd?.blocks[0]).toEqual({ t: 'text', text: '/proxy-force on' });
    const out = simplify({ type: 'system', subtype: 'local_command', uuid: 'b', timestamp: 't', content: '<local-command-stdout>nscc: ok</local-command-stdout>' });
    expect(out?.blocks[0]).toMatchObject({ t: 'local', text: 'nscc: ok' });
  });
  it('drops empty output and keeps the caveat hidden', () => {
    expect(simplify({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>(no content)</local-command-stdout>' })).toBeNull();
    expect(simplify({ type: 'user', isMeta: true, message: { content: '<local-command-caveat>x</local-command-caveat>' } })).toBeNull();
  });
});

describe('compact summary', () => {
  it('collapses to a single compact block instead of a long user message', () => {
    const m = simplify({ type: 'user', isCompactSummary: true, uuid: 'k', timestamp: 't', message: { content: 'This session is being continued…' } });
    expect(m?.blocks).toHaveLength(1);
    expect(m?.blocks[0].t).toBe('compact');
  });
});

describe('trust prompt guard', () => {
  it('reports no trust prompt for a session that does not exist', async () => {
    const { trustPromptShowing } = await import('../src/web/sessions.js');
    expect(trustPromptShowing('nope00')).toBe(false);
  });
});
