import { describe, it, expect } from 'vitest';
import { StreamingMessage, splitForDiscord, openFenceCarry, tailThinkingLines } from '../src/ui/streamingMessage.js';

describe('openFenceCarry', () => {
  it('returns empty when no fence is open', () => {
    expect(openFenceCarry('hello world')).toBe('');
    expect(openFenceCarry('```ts\nfoo\n```')).toBe('');
  });

  it('reopens a plain fence when left open', () => {
    expect(openFenceCarry('```\nfoo')).toBe('```\n');
  });

  it('reopens a language-tagged fence', () => {
    expect(openFenceCarry('text\n```python\nprint(1)')).toBe('```python\n');
  });
});

describe('tailThinkingLines', () => {
  it('returns the last 3 non-empty lines', () => {
    const out = tailThinkingLines('one\ntwo\nthree\nfour\nfive');
    expect(out).toBe('three\nfour\nfive');
  });

  it('strips trailing blank lines', () => {
    const out = tailThinkingLines('a\nb\nc\n\n\n');
    expect(out).toBe('a\nb\nc');
  });

  it('keeps the tail of overly long lines', () => {
    const long = 'x'.repeat(300);
    const out = tailThinkingLines(`short\n${long}`);
    const last = out.split('\n').pop()!;
    expect(last.length).toBeLessThanOrEqual(120);
    expect(last.startsWith('…')).toBe(true);
    expect(last.endsWith('xxx')).toBe(true);
  });
});

describe('StreamingMessage', () => {
  it('accepts thinking deltas without throwing', () => {
    const stream = new StreamingMessage({ send: async () => ({ edit: async () => undefined }) } as never);
    expect(() => stream.appendThinking('thinking')).not.toThrow();
  });

  it('calls onFirstMessage when it sends the first streaming embed', async () => {
    let called = false;
    const stream = new StreamingMessage(
      { send: async () => ({ edit: async () => undefined }) } as never,
      { onFirstMessage: () => { called = true; } },
    );
    stream.appendText('hello');
    await stream.finalize();
    expect(called).toBe(true);
  });
});

describe('splitForDiscord', () => {
  it('returns one chunk for short text', () => {
    expect(splitForDiscord('hello')).toEqual(['hello']);
    expect(splitForDiscord('')).toEqual([]);
  });

  it('keeps every chunk within the limit and never cuts a line', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `| row ${i} | value ${i} |`);
    const chunks = splitForDiscord(lines.join('\n'));
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(2000);
    const rejoined = chunks.map((c) => c.replace(/\n$/, '')).join('\n');
    expect(rejoined).toBe(lines.join('\n'));
  });

  it('closes a cut code block and reopens it with the language', () => {
    const body = Array.from({ length: 200 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const chunks = splitForDiscord('intro\n```ts\n' + body + '\n```\nafter');
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(2000);
      const fences = c.split('\n').filter((l) => l.startsWith('```')).length;
      expect(fences % 2).toBe(0);
    }
    expect(chunks[1]!.startsWith('```ts\n')).toBe(true);
    expect(chunks.at(-1)!.endsWith('after')).toBe(true);
  });

  it('hard-splits a single line longer than the limit', () => {
    const chunks = splitForDiscord('x'.repeat(4500));
    expect(chunks.map((c) => c.length)).toEqual([2000, 2000, 500]);
  });
});

describe('StreamingMessage content mode', () => {
  function fakeChannel() {
    const sent: Array<{ content?: string; embeds?: unknown[]; edits: unknown[] }> = [];
    const channel = {
      send: async (p: { content: string; embeds: unknown[] }) => {
        const rec = { content: p.content, embeds: p.embeds, edits: [] as unknown[] };
        sent.push(rec);
        return {
          edit: async (e: { content: string; embeds: unknown[] }) => { rec.edits.push(e); rec.content = e.content; rec.embeds = e.embeds; },
          delete: async () => undefined,
        };
      },
    };
    return { channel, sent };
  }

  it('sends the reply as message content with a status embed', async () => {
    const { channel, sent } = fakeChannel();
    const stream = new StreamingMessage(channel as never, { title: 'm' });
    stream.appendText('짧은 답장');
    await stream.finalize();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toBe('짧은 답장');
    expect(sent[0]!.embeds).toHaveLength(1);
  });

  it('splits long replies into multiple content messages; only the last keeps the embed', async () => {
    const { channel, sent } = fakeChannel();
    const stream = new StreamingMessage(channel as never);
    stream.appendText(Array.from({ length: 400 }, (_, i) => `- item ${i}`).join('\n'));
    await stream.finalize();
    expect(sent.length).toBeGreaterThan(1);
    for (const m of sent) expect(m.content!.length).toBeLessThanOrEqual(2000);
    sent.slice(0, -1).forEach((m) => expect(m.embeds).toEqual([]));
    expect(sent.at(-1)!.embeds).toHaveLength(1);
  });
});
