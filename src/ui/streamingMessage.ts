import { EmbedBuilder, type Message, type MessageEditOptions, type SendableChannels } from 'discord.js';
import type { UsageDelta } from '../claude/types.js';

/** Discord message.content 최대 길이. */
export const CONTENT_LIMIT = 2000;
const EMBED_DESC_LIMIT = 4096;
const FLUSH_DEBOUNCE_MS = 350;
const THINKING_TAIL_LINES = 3;
const THINKING_LINE_MAX_CHARS = 120;
const FENCE_RE = /^\s*```(\S*)\s*$/;
const FENCE_CLOSE = '```';

export interface StreamingMessageOptions {
  title?: string;
  color?: number;
  /** ms — debounce window for edits. Default 350ms (~3 edits/s). */
  debounceMs?: number;
  onFirstMessage?: (msg: Message) => void;
}

/**
 * Streams Claude's reply as plain message content (not embed) so that
 * Discord mobile offers "Copy Text". Long replies are split into several
 * 2000-char messages by `splitForDiscord`. Status (model, thinking tail,
 * tool, usage) lives in a small embed attached to the last message only,
 * so copying the text yields just the reply body.
 */
export class StreamingMessage {
  private text = '';
  private msgs: Message[] = [];
  /** 메시지별 마지막으로 보낸 payload — 변경 없는 메시지는 edit을 건너뛴다. */
  private sent: string[] = [];
  private thinking = '';
  private toolName: string | null = null;
  private usage: UsageDelta | null = null;
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;
  private finalized = false;
  private readonly debounceMs: number;

  constructor(
    private readonly channel: SendableChannels,
    private readonly opts: StreamingMessageOptions = {},
  ) {
    this.debounceMs = opts.debounceMs ?? FLUSH_DEBOUNCE_MS;
  }

  appendText(s: string): void {
    if (s.length === 0) return;
    this.text += s;
    this.scheduleFlush();
  }

  appendThinking(s: string): void {
    if (s.length === 0) return;
    this.thinking = (this.thinking + s).slice(-1200);
    this.scheduleFlush();
  }

  setTool(name: string | null): void {
    this.toolName = name;
    this.scheduleFlush();
  }

  setUsage(u: UsageDelta): void {
    this.usage = u;
    this.scheduleFlush();
  }

  async finalize(): Promise<void> {
    this.finalized = true;
    this.thinking = '';
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // 진행 중인 flush가 있으면 완료될 때까지 대기 후 최종 flush
    while (this.flushing) {
      await new Promise<void>(r => setTimeout(r, 16));
    }
    await this.flushNow();
  }

  private scheduleFlush(): void {
    if (this.timer || this.finalized) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flushNow();
    }, this.debounceMs);
  }

  private async flushNow(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      const chunks = splitForDiscord(this.text);
      if (chunks.length === 0) chunks.push('');
      for (let i = 0; i < chunks.length; i++) {
        const isLast = i === chunks.length - 1;
        const payload: MessageEditOptions = {
          content: chunks[i]!,
          embeds: isLast ? [this.buildStatusEmbed(chunks[i]!.length === 0)] : [],
          // 응답 본문에 @everyone·<@id>가 있어도 실제 멘션이 울리지 않게 한다.
          allowedMentions: { parse: [] },
        };
        const key = JSON.stringify({ c: payload.content, e: (payload.embeds as EmbedBuilder[]).map((e) => e.toJSON()) });
        const existing = this.msgs[i];
        if (existing) {
          if (this.sent[i] === key) continue;
          await existing.edit(payload);
        } else {
          const { content, embeds, allowedMentions } = payload;
          this.msgs[i] = await this.channel.send({ content: content ?? '', embeds: embeds as EmbedBuilder[], allowedMentions });
          if (i === 0) this.opts.onFirstMessage?.(this.msgs[i]!);
        }
        this.sent[i] = key;
      }
      // 분할 결과가 줄어든 경우(드묾) 남는 메시지를 지운다.
      while (this.msgs.length > chunks.length) {
        const extra = this.msgs.pop()!;
        this.sent.pop();
        await extra.delete().catch(() => {});
      }
    } finally {
      this.flushing = false;
    }
  }

  private buildStatusEmbed(bodyEmpty: boolean): EmbedBuilder {
    const e = new EmbedBuilder().setColor(this.opts.color ?? 0x5865f2);
    if (this.opts.title) e.setTitle(this.opts.title);
    const description = this.buildStatusDescription(bodyEmpty);
    if (description) e.setDescription(description);
    const footer = buildFooter(this.toolName, this.usage, this.finalized);
    if (footer) e.setFooter({ text: footer });
    return e;
  }

  private buildStatusDescription(bodyEmpty: boolean): string {
    const parts: string[] = [];
    if (bodyEmpty && !this.finalized) parts.push('⏳ 응답 대기 중…');
    const tail = this.thinking.length > 0 ? tailThinkingLines(this.thinking) : '';
    if (tail.length > 0) parts.push(`> thinking\n\`\`\`\n${tail}\n\`\`\``);
    return parts.join('\n\n').slice(0, EMBED_DESC_LIMIT);
  }
}

/**
 * Splits `text` into chunks of at most `limit` chars for Discord content.
 * - Splits only at line boundaries, so table rows and list items stay whole.
 * - A fenced code block cut by a split is closed at the end of the chunk and
 *   re-opened (with its language tag) at the start of the next one.
 * - A single line longer than a chunk is hard-split as a last resort.
 * The final chunk is left as-is (an open fence there is still streaming).
 */
export function splitForDiscord(text: string, limit = CONTENT_LIMIT): string[] {
  if (text.length === 0) return [];
  const chunks: string[] = [];
  const lines = text.split('\n');
  let cur = '';
  let hasBody = false;
  let fence: string | null = null; // 현재 열려 있는 펜스의 여는 줄 (예: '```ts')

  const closing = (): string => (fence === null ? '' : (cur.endsWith('\n') ? '' : '\n') + FENCE_CLOSE);
  const flush = (): void => {
    chunks.push(cur + closing());
    cur = fence === null ? '' : fence + '\n';
    hasBody = false;
  };

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]! + (i < lines.length - 1 ? '\n' : '');
    const m = FENCE_RE.exec(lines[i]!);
    const fenceAfter: string | null = m ? (fence === null ? '```' + (m[1] ?? '') : null) : fence;
    // 줄을 넣은 뒤 펜스가 열려 있으면 닫는 펜스 자리를 남겨 둔다.
    const reserve = fenceAfter === null ? 0 : FENCE_CLOSE.length + 1;

    while (cur.length + line.length + reserve > limit) {
      if (hasBody) {
        flush();
        continue;
      }
      // 빈 청크에도 안 들어가는 긴 줄 — 강제로 자른다.
      let space = limit - cur.length - (fence === null ? 0 : FENCE_CLOSE.length + 1);
      const code = line.charCodeAt(space - 1);
      if (code >= 0xd800 && code <= 0xdbff) space -= 1; // 서로게이트 쌍을 가르지 않는다
      cur += line.slice(0, space);
      line = line.slice(space);
      hasBody = true;
      flush();
    }
    cur += line;
    hasBody = true;
    fence = fenceAfter;
  }
  if (hasBody) chunks.push(cur);
  return chunks;
}

export function tailThinkingLines(text: string): string {
  const lines = text.split('\n');
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
  const tail = lines.slice(-THINKING_TAIL_LINES).map((l) =>
    l.length > THINKING_LINE_MAX_CHARS ? '…' + l.slice(-(THINKING_LINE_MAX_CHARS - 1)) : l,
  );
  return tail.join('\n');
}

function buildFooter(tool: string | null, u: UsageDelta | null, done: boolean): string | null {
  const parts: string[] = [];
  if (tool) parts.push(`🛠 ${tool}`);
  if (u) {
    parts.push(`in ${u.inputTokens} / out ${u.outputTokens}`);
    if (typeof u.costUsd === 'number') parts.push(`$${u.costUsd.toFixed(4)}`);
  }
  parts.push(done ? '✅ done' : '… streaming');
  return parts.join(' • ');
}

/**
 * If `text` ends inside an unclosed fenced code block, returns
 * the trailing fence (and language) so it can be re-opened in the
 * next message. Otherwise returns ''.
 */
export function openFenceCarry(text: string): string {
  const lines = text.split('\n');
  let inFence = false;
  let lang = '';
  for (const line of lines) {
    const m = /^```(\S*)\s*$/.exec(line);
    if (m) {
      if (inFence) {
        inFence = false;
        lang = '';
      } else {
        inFence = true;
        lang = m[1] ?? '';
      }
    }
  }
  return inFence ? '```' + lang + '\n' : '';
}
