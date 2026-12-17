import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config/schema.js';
import type { SendCallbacks } from '../src/session/manager.js';

class FakeRunner extends EventEmitter {
  static instances: FakeRunner[] = [];
  alive = false;
  busy = false;
  sent: string[] = [];
  injectedPrompts: string[] = [];
  outstanding: string[] = [];
  model: string | null = null;
  closed = false;

  constructor(readonly opts: { resumeSessionId?: string }) {
    super();
    FakeRunner.instances.push(this);
  }
  get isAlive(): boolean {
    return this.alive;
  }
  get isBusy(): boolean {
    return this.alive && this.busy;
  }
  async start(): Promise<void> {
    this.alive = true;
    this.emit('init', { session_id: 'sess-1', cwd: '', model: '' });
  }
  async send(prompt: string): Promise<string> {
    this.busy = true;
    this.sent.push(prompt);
    const id = `u${this.sent.length}`;
    this.outstanding = [id];
    return id;
  }
  async inject(prompt: string): Promise<string | null> {
    if (!this.isBusy) return null;
    this.injectedPrompts.push(prompt);
    const id = `i${this.injectedPrompts.length}`;
    this.outstanding.push(id);
    return id;
  }
  async interrupt(): Promise<{ interrupted: boolean; cancelled: string[] }> {
    if (!this.isBusy) return { interrupted: false, cancelled: [] };
    const cancelled = this.outstanding.filter((id) => id.startsWith('i'));
    this.finishTurn('error_during_execution');
    return { interrupted: true, cancelled };
  }
  /** Result answering only some messages; the turn stays open. */
  partialResult(answered: string[]): void {
    this.outstanding = this.outstanding.filter((id) => !answered.includes(id));
    this.emit('end', { type: 'result', subtype: 'success', is_error: false, duration_ms: 0, num_turns: 1, session_id: 'sess-1', user_message_uuids: answered, turnComplete: false });
  }
  async setModel(model: string): Promise<void> {
    this.model = model;
  }
  async close(): Promise<void> {
    this.alive = false;
    this.closed = true;
    this.emit('exit', 0, null);
  }
  finishTurn(subtype = 'success'): void {
    this.busy = false;
    this.outstanding = [];
    this.emit('end', { type: 'result', subtype, is_error: false, duration_ms: 0, num_turns: 1, session_id: 'sess-1', turnComplete: true });
  }
  crash(): void {
    this.alive = false;
    this.emit('exit', 1, null);
  }
}

vi.mock('../src/claude/runner.js', () => ({ ClaudeRunner: FakeRunner }));

const { SessionManager } = await import('../src/session/manager.js');

function makeConfig(): Config {
  return {
    discordToken: 't',
    discordClientId: 'c',
    discordGuildId: undefined,
    allowedUserIds: ['u'],
    claudeBin: 'claude',
    defaultModel: 'sonnet',
    permissionMode: 'default',
    defaultLang: 'ko',
    thinkingLang: 'off',
    requireMention: false,
    defaultCwd: mkdtempSync(join(tmpdir(), 'cdb-sess-')),
    cdbHome: '/tmp/cdb',
    logLevel: 'info',
    idleTimeoutMs: 60_000,
  };
}

const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;

function callbacks(): SendCallbacks & { texts: string[]; ended: number; starts: unknown[] } {
  const cb = {
    texts: [] as string[],
    ended: 0,
    starts: [] as unknown[],
    onText: (d: string) => cb.texts.push(d),
    onToolUse: () => undefined,
    onUsage: () => undefined,
    onError: () => undefined,
    onEnd: () => {
      cb.ended++;
    },
    onTurnStart: (info: unknown) => cb.starts.push(info),
  };
  return cb;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  FakeRunner.instances = [];
  vi.useRealTimers();
});

describe('SessionManager persistent runner', () => {
  it('reuses one process across turns and routes events to the current turn', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    const first = callbacks();
    const p1 = sessions.send('ch', 'one', first);
    await tick();
    const runner = FakeRunner.instances[0]!;
    runner.emit('text', 'a');
    runner.finishTurn();
    await p1;

    expect(runner.isAlive).toBe(true);
    expect(sessions.hasActiveRunner('ch')).toBe(false);

    const second = callbacks();
    const p2 = sessions.send('ch', 'two', second);
    await tick();
    runner.emit('text', 'b');
    runner.finishTurn();
    await p2;

    expect(FakeRunner.instances).toHaveLength(1);
    expect(runner.sent).toEqual(['one', 'two']);
    expect(first.texts).toEqual(['a']);
    expect(second.texts).toEqual(['b']);
    expect(first.ended).toBe(1);
    expect(second.ended).toBe(1);
    expect(first.starts[0]).toMatchObject({ spawned: true, idleMs: null });
    expect(second.starts[0]).toMatchObject({ spawned: false });
  });

  it('stop interrupts the turn but keeps the process alive', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    const cb = callbacks();
    const p = sessions.send('ch', 'long', cb);
    await tick();
    expect(sessions.hasActiveRunner('ch')).toBe(true);

    await expect(sessions.stop('ch')).resolves.toEqual({ interrupted: true, dropped: 0 });
    await p;

    const runner = FakeRunner.instances[0]!;
    expect(runner.isAlive).toBe(true);
    expect(cb.ended).toBe(1);
    await expect(sessions.stop('ch')).resolves.toEqual({ interrupted: false, dropped: 0 });
  });

  it('queues a message sent during a turn and delivers it after the turn ends', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    const first = callbacks();
    const second = callbacks();
    const p1 = sessions.send('ch', 'one', first);
    await tick();
    const p2 = sessions.send('ch', 'two', second);
    await tick();

    const runner = FakeRunner.instances[0]!;
    expect(sessions.queuedCount('ch')).toBe(1);
    expect(runner.sent).toEqual(['one']);
    expect(second.starts).toHaveLength(0);

    runner.finishTurn();
    await expect(p1).resolves.toBe(true);
    await tick();
    expect(runner.sent).toEqual(['one', 'two']);
    runner.emit('text', 'b');
    runner.finishTurn();
    await expect(p2).resolves.toBe(true);
    expect(second.texts).toEqual(['b']);
    expect(first.texts).toEqual([]);
  });

  it('injects a message into the turn in flight and streams its output to the same turn', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    const cb = callbacks();
    const partials: unknown[] = [];
    cb.onPartialEnd = (r) => partials.push(r);
    const p = sessions.send('ch', 'one', cb);
    await tick();
    const runner = FakeRunner.instances[0]!;

    await expect(sessions.inject('ch', 'also this')).resolves.toBe(true);
    expect(runner.injectedPrompts).toEqual(['also this']);
    expect(runner.sent).toEqual(['one']);

    // 끼워 넣은 메시지가 별도 턴으로 이어지는 경우: 턴은 열린 채 같은 콜백으로 출력
    runner.emit('text', 'a');
    runner.partialResult(['u1']);
    expect(partials).toHaveLength(1);
    expect(cb.ended).toBe(0);
    expect(sessions.hasActiveRunner('ch')).toBe(true);
    runner.emit('text', 'b');
    runner.finishTurn();
    await p;
    expect(cb.texts).toEqual(['a', 'b']);
    expect(cb.ended).toBe(1);
  });

  it('inject returns false when no turn is in flight', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    await expect(sessions.inject('ch', 'x')).resolves.toBe(false);
    const p = sessions.send('ch', 'one', callbacks());
    await tick();
    FakeRunner.instances[0]!.finishTurn();
    await p;
    await expect(sessions.inject('ch', 'x')).resolves.toBe(false);
  });

  it('stop cancels injected messages and reports them', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    const p = sessions.send('ch', 'one', callbacks());
    await tick();
    let cancelled = 0;
    await sessions.inject('ch', 'two', () => cancelled++);
    await expect(sessions.stop('ch')).resolves.toEqual({ interrupted: true, dropped: 1 });
    await p;
    expect(cancelled).toBe(1);
  });

  it('stop drops queued messages without running them', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    const p1 = sessions.send('ch', 'one', callbacks());
    await tick();
    const queued = callbacks();
    const p2 = sessions.send('ch', 'two', queued);
    await tick();

    await expect(sessions.stop('ch')).resolves.toEqual({ interrupted: true, dropped: 1 });
    await expect(p1).resolves.toBe(true);
    await expect(p2).resolves.toBe(false);
    expect(FakeRunner.instances[0]!.sent).toEqual(['one']);
    expect(queued.starts).toHaveLength(0);

    // 취소 이후 새 메시지는 정상 실행
    const p3 = sessions.send('ch', 'three', callbacks());
    await tick();
    FakeRunner.instances[0]!.finishTurn();
    await expect(p3).resolves.toBe(true);
  });

  it('drops queued messages when the session is replaced by resume', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    const p1 = sessions.send('ch', 'one', callbacks());
    await tick();
    const p2 = sessions.send('ch', 'two', callbacks());
    await tick();

    await sessions.resumeSession('ch', 'other-sess');
    await expect(p1).resolves.toBe(true);
    await expect(p2).resolves.toBe(false);
    expect(FakeRunner.instances).toHaveLength(1);
  });

  it('closes the process after the idle timeout', async () => {
    vi.useFakeTimers();
    const sessions = new SessionManager({ config: makeConfig(), log });
    const p = sessions.send('ch', 'hi', callbacks());
    await vi.advanceTimersByTimeAsync(0);
    const runner = FakeRunner.instances[0]!;
    runner.finishTurn();
    await p;

    await vi.advanceTimersByTimeAsync(59_000);
    expect(runner.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(runner.closed).toBe(true);
    expect(sessions.get('ch')?.runner).toBeNull();

    // 다음 메시지는 저장된 세션 ID로 resume
    const p2 = sessions.send('ch', 'again', callbacks());
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeRunner.instances[1]!.opts.resumeSessionId).toBe('sess-1');
    FakeRunner.instances[1]!.finishTurn();
    await p2;
  });

  it('applies model changes to the live process', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    const p = sessions.send('ch', 'hi', callbacks());
    await tick();
    FakeRunner.instances[0]!.finishTurn();
    await p;

    sessions.setModel('ch', 'opus');
    await tick();
    expect(FakeRunner.instances[0]!.model).toBe('opus');
  });

  it('clear closes the process and starts a fresh session next time', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    const p = sessions.send('ch', 'hi', callbacks());
    await tick();
    FakeRunner.instances[0]!.finishTurn();
    await p;

    await sessions.clearContext('ch');
    expect(FakeRunner.instances[0]!.closed).toBe(true);

    const p2 = sessions.send('ch', 'fresh', callbacks());
    await tick();
    expect(FakeRunner.instances[1]!.opts.resumeSessionId).toBeUndefined();
    FakeRunner.instances[1]!.finishTurn();
    await p2;
  });

  it('ends the turn with an error when the process dies mid-turn', async () => {
    const sessions = new SessionManager({ config: makeConfig(), log });
    const cb = callbacks();
    const errors: string[] = [];
    cb.onError = (e) => {
      errors.push(e.message);
    };
    const p = sessions.send('ch', 'hi', cb);
    await tick();
    FakeRunner.instances[0]!.crash();
    await p;

    expect(cb.ended).toBe(1);
    expect(errors).toHaveLength(1);
    expect(sessions.get('ch')?.runner).toBeNull();
    expect(sessions.hasActiveRunner('ch')).toBe(false);
  });
});
