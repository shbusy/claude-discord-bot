import { EmbedBuilder, Events, type Message, type SendableChannels, type TextChannel, ChannelType } from 'discord.js';
import type { AppContext } from '../types.js';
import { StreamingMessage } from '../../ui/streamingMessage.js';
import { showPermissionPrompt, type PermissionState } from '../../ui/permissionPrompt.js';
import { showAskUserQuestion } from '../../ui/askUserQuestion.js';
import { ThreadRouter } from '../../ui/threadRouter.js';
import { UsageTracker } from '../../usage/tracker.js';
import {
  extractOutputFilePath,
  formatAttachmentsForPrompt,
  saveMessageAttachments,
  shouldAttachOutputFile,
} from '../../util/attachments.js';
import type { UsageDelta } from '../../claude/types.js';
import { USAGE_CHANNEL_NAMES } from '../channelNames.js';
import { recordRateLimit, getStoredLimits, shouldNotifyBucket, type StoredLimit } from '../../usage/rateLimitStore.js';
import { getAnthropicUsage } from '../../usage/anthropicUsageApi.js';

export function registerMessageCreate(ctx: AppContext): void {
  ctx.client.on(Events.MessageCreate, (msg) => {
    void onMessage(msg, ctx).catch((err) => ctx.log.error({ err }, 'messageCreate 처리 실패'));
  });
}

async function onMessage(msg: Message, ctx: AppContext): Promise<void> {
  if (msg.author.bot) return;
  if (!ctx.config.allowedUserIds.includes(msg.author.id)) return;
  if (!msg.channel.isSendable()) return;
  if (!ctx.client.user) return;
  const mentioned = msg.mentions.users.has(ctx.client.user.id);
  if (ctx.config.requireMention && !mentioned) return;
  // 멘션 없이 반응할 때도 사용량 알림 채널은 대화 채널이 아니므로 무시한다.
  if (!mentioned && 'name' in msg.channel && USAGE_CHANNEL_NAMES.includes(msg.channel.name ?? '')) return;
  if (ctx.pluginRegistry && await ctx.pluginRegistry.runUserMessageHooks(msg, ctx)) return;

  const prompt = await buildPrompt(msg, ctx);
  if (prompt.length === 0) {
    await msg.reply('프롬프트를 입력해주세요.');
    return;
  }

  // 재시작 후 토픽에서 세션 메타데이터 복원
  if (!ctx.sessions.get(msg.channelId) && msg.channel.type === ChannelType.GuildText) {
    const topic = (msg.channel as TextChannel).topic;
    ctx.sessions.restoreFromTopic(msg.channelId, topic);
  }
  // 진행 중인 턴이 있으면 Claude Code처럼 그 턴에 끼워 넣는다. 답변은 진행 중인 응답 메시지에 이어서 나온다.
  if (ctx.sessions.hasActiveRunner(msg.channelId)) {
    const injected = await ctx.sessions.inject(msg.channelId, prompt, () => {
      void removeOwnReaction(msg, '📥').then(() => msg.react('🚫')).catch(() => {});
    });
    if (injected) {
      await msg.react('📥').catch(() => {});
      return;
    }
  }

  const session = ctx.sessions.get(msg.channelId);
  const isGuildText = msg.channel.type === ChannelType.GuildText;
  const threadRouter = isGuildText ? new ThreadRouter(msg.channel as TextChannel) : null;
  const stream = new StreamingMessage(msg.channel, {
    title: `🤖 ${session?.meta.model ?? ctx.config.defaultModel}`,
    color: 0x5865f2,
    onFirstMessage: (firstMsg) => threadRouter?.setParent(firstMsg),
  });

  const tracker = new UsageTracker(ctx.config.cdbHome, {
    sessionId: session?.meta.sessionId ?? '',
    channelId: msg.channelId,
    userId: msg.author.id,
    model: session?.meta.model ?? ctx.config.defaultModel,
  });
  const turnUsage = createEmptyUsage();
  const outputFiles = new Map<string, string>();
  let lastRateLimit: unknown = null;
  const permState: PermissionState = { lastMsg: null };

  // 끼워 넣을 수 없는 상태(프로세스 기동 중 등)면 대기열에 넣는다. 앞 턴이 끝나면 자동으로 전달된다.
  const queued = ctx.sessions.hasActiveRunner(msg.channelId);
  if (queued) await msg.react('⏳').catch(() => {});

  const ran = await ctx.sessions.send(msg.channelId, prompt, {
    onText: (delta) => stream.appendText(delta),
    onThinking: (delta) => stream.appendThinking(delta),
    onToolUse: (b) => {
      stream.setTool(b.name);
      // AskUserQuestion은 채널에 인터랙티브 UI가 뜨므로 별도 스레드를 만들지 않는다.
      if (b.name === 'AskUserQuestion') return;
      const current = ctx.sessions.get(msg.channelId);
      const outputFile = extractOutputFilePath(b.name, b.input, current?.meta.cwd ?? ctx.config.defaultCwd);
      if (outputFile) outputFiles.set(b.id, outputFile);
      if (threadRouter) {
        void threadRouter.postToolUse(b.id, b.name, b.input).catch((err) =>
          ctx.log.warn({ err }, '도구 스레드 생성 실패'),
        );
      }
    },
    onToolResult: (b) => {
      if (threadRouter) {
        const file = outputFiles.get(b.toolUseId);
        const current = ctx.sessions.get(msg.channelId);
        const files = file && current && !b.isError && shouldAttachOutputFile(file, current.meta.cwd) ? [file] : [];
        void threadRouter.postToolResult(b.toolUseId, b.content, files).catch((err) =>
          ctx.log.warn({ err }, '도구 결과 게시 실패'),
        );
      }
      if (b.isError) stream.setTool('tool error');
    },
    // 끼워 넣은 메시지가 별도 턴으로 이어지는 경우 — 같은 응답에 문단을 나눠 이어 붙인다.
    onPartialEnd: () => stream.appendText('\n\n'),
    onTurnStart: (info) => {
      tracker.setTurnStart(info);
      if (queued) void removeOwnReaction(msg, '⏳');
    },
    onUsage: (u) => {
      stream.setUsage(u);
      tracker.record(u);
      addUsage(turnUsage, u);
    },
    onRateLimit: (info) => {
      lastRateLimit = info;
      recordRateLimit(info);
      ctx.log.info({ rateLimitInfo: info }, '[rate_limit_event] raw data');
    },
    onError: (err) => {
      ctx.log.error({ err }, 'runner 에러');
      stream.appendText(`\n❌ ${err.message}`);
    },
    onEnd: () => {
      // 세션 ID가 init 이벤트에서 갱신됐을 수 있음
      const current = ctx.sessions.get(msg.channelId);
      if (current?.meta.sessionId) {
        tracker.updateSessionId(current.meta.sessionId);
        tracker.flush();
      }

      void stream.finalize().then(async () => {
        if (threadRouter) {
          await threadRouter.finalize().catch(() => {});
        }
        if (isGuildText) {
          void ctx.sessions.syncTopic(msg.channel as TextChannel).catch((err) =>
            ctx.log.warn({ err }, '토픽 동기화 실패'),
          );
          void postUsageUpdate(msg.channel as TextChannel, turnUsage, lastRateLimit).catch((err) =>
            ctx.log.warn({ err }, '사용량 채널 업데이트 실패'),
          );
        }
      });
    },
    onPermission: (req) => showPermissionPrompt(msg.channel as SendableChannels, req, ctx.config.allowedUserIds, { state: permState }),
    onAskUserQuestion: (req) => showAskUserQuestion(msg.channel as SendableChannels, req, ctx.config.allowedUserIds),
  });

  // /cdb stop으로 대기 중에 취소된 메시지
  if (!ran) {
    await removeOwnReaction(msg, '⏳');
    await msg.react('🚫').catch(() => {});
  }
}

async function removeOwnReaction(msg: Message, emoji: string): Promise<void> {
  const reaction = msg.reactions.cache.get(emoji);
  if (reaction) await reaction.users.remove(msg.client.user.id).catch(() => {});
}

function stripMention(content: string, botId: string): string {
  return content.replace(new RegExp(`<@!?${botId}>`, 'g'), '');
}

async function buildPrompt(msg: Message, ctx: AppContext): Promise<string> {
  const text = stripMention(msg.content, ctx.client.user!.id).trim();
  try {
    const attachments = await saveMessageAttachments(msg, ctx.config.cdbHome);
    return [text, formatAttachmentsForPrompt(attachments)].filter((s) => s.length > 0).join('\n\n');
  } catch (err) {
    ctx.log.warn({ err, messageId: msg.id }, '첨부 파일 저장 실패');
    const fallback = `첨부 파일 저장에 실패했습니다: ${(err as Error).message}`;
    return [text, fallback].filter((s) => s.length > 0).join('\n\n');
  }
}

function formatRateLimit(info: unknown): string {
  if (!info || typeof info !== 'object') return String(info);
  const i = info as { status?: unknown; rateLimitType?: unknown; utilization?: unknown; resetsAt?: unknown };
  return [
    typeof i.status === 'string' ? i.status : undefined,
    typeof i.rateLimitType === 'string' ? i.rateLimitType : undefined,
    typeof i.utilization === 'number' ? `${Math.round(i.utilization * 100)}%` : undefined,
    typeof i.resetsAt === 'number' ? `reset ${new Date(i.resetsAt * 1000).toISOString()}` : undefined,
  ].filter(Boolean).join(' ');
}

function createEmptyUsage(): UsageDelta {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    costUsd: undefined,
  };
}

function addUsage(target: UsageDelta, delta: UsageDelta): void {
  if (delta.final) {
    target.inputTokens = delta.inputTokens;
    target.outputTokens = delta.outputTokens;
    target.cacheCreationInputTokens = delta.cacheCreationInputTokens ?? 0;
    target.cacheReadInputTokens = delta.cacheReadInputTokens ?? 0;
    target.costUsd = delta.costUsd;
    target.final = true;
    return;
  }
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.cacheCreationInputTokens = (target.cacheCreationInputTokens ?? 0) + (delta.cacheCreationInputTokens ?? 0);
  target.cacheReadInputTokens = (target.cacheReadInputTokens ?? 0) + (delta.cacheReadInputTokens ?? 0);
  if (typeof delta.costUsd === 'number') target.costUsd = delta.costUsd;
}

export async function postUsageUpdate(channel: TextChannel, usage: UsageDelta, rateLimit: unknown): Promise<void> {
  const limits = getStoredLimits();

  // Anthropic OAuth Usage API에서 실제 5시간 사용량 가져오기
  const anthropicUsage = await getAnthropicUsage();

  let fiveHourPct = anthropicUsage?.fiveHour ?? null;
  let fiveHourResetAt = anthropicUsage?.fiveHourResetAt ?? null;

  // API에서 가져온 실제 utilization으로 bucket 판단 (0-100% → 0.0-1.0)
  if (fiveHourPct !== null) {
    recordRateLimit({
      rateLimitType: 'five_hour',
      status: 'allowed',
      utilization: fiveHourPct / 100,
      resetsAt: fiveHourResetAt ? fiveHourResetAt.getTime() / 1000 : undefined,
    });
  } else {
    // API 실패(토큰 만료·401 등) 시 CLI rate_limit_event(unifiedWindows)에서 받은 값을 쓴다
    const stored = limits.find((l) => l.rateLimitType === 'five_hour');
    if (stored) {
      fiveHourPct = Math.round(stored.utilization * 100);
      fiveHourResetAt = stored.resetsAt != null ? new Date(stored.resetsAt * 1000) : null;
    }
  }

  // 알림 조건: 5시간 사용량이 10% 구간을 새로 넘었을 때만 (7일 경고 상태는 알림 트리거로 쓰지 않는다)
  if (!shouldNotifyBucket('five_hour')) return;

  const hasUrgentLimit = limits.some(
    (l) => l.status === 'rejected' || l.status === 'allowed_warning',
  );

  const usageChannel = channel.guild.channels.cache.find(
    (ch) => ch.type === ChannelType.GuildText && USAGE_CHANNEL_NAMES.includes(ch.name),
  ) as TextChannel | undefined;
  if (!usageChannel) return;

  const embed = new EmbedBuilder()
    .setTitle('📊 세션 사용량')
    .setColor(pickEmbedColor(limits))
    .addFields(
      { name: '채널', value: `<#${channel.id}>`, inline: true },
      { name: 'Input', value: usage.inputTokens.toLocaleString(), inline: true },
      { name: 'Output', value: usage.outputTokens.toLocaleString(), inline: true },
    )
    .setTimestamp(new Date());

  if (typeof usage.costUsd === 'number') {
    embed.addFields({ name: 'Cost', value: `$${usage.costUsd.toFixed(4)}`, inline: true });
  }

  // 5시간 사용량 (API에서 직접 가져온 실제 값)
  if (fiveHourPct !== null) {
    const bar = progressBar(fiveHourPct / 100);
    const resetStr = fiveHourResetAt ? ` · reset ${formatResetTime(fiveHourResetAt.getTime() / 1000)}` : '';
    embed.addFields({
      name: '5시간 사용량',
      value: `\`${bar} ${fiveHourPct}%${resetStr}\``,
    });
  }

  if (hasUrgentLimit && limits.length > 0) {
    embed.addFields({ name: '⚠️ 한도', value: formatLimitsBlock(limits) });
  } else if (rateLimit && fiveHourPct === null) {
    embed.addFields({ name: 'Rate limit', value: formatRateLimit(rateLimit) || 'unknown' });
  }

  await usageChannel.send({ embeds: [embed] });
}

const LIMIT_LABELS: Record<StoredLimit['rateLimitType'], string> = {
  five_hour: '⏱ 5h     ',
  seven_day: '📅 7d     ',
  seven_day_opus: '📅 7d Opus',
  seven_day_sonnet: '📅 7d Sonn',
  overage: '💸 Overage',
};

function formatLimitsBlock(limits: StoredLimit[]): string {
  const lines = limits.map((l) => {
    const label = LIMIT_LABELS[l.rateLimitType] ?? l.rateLimitType;
    const bar = progressBar(l.utilization);
    const pct = `${Math.round(l.utilization * 100).toString().padStart(3, ' ')}%`;
    const reset = l.resetsAt ? ` · reset ${formatResetTime(l.resetsAt)}` : '';
    const warn = l.status === 'allowed_warning' ? ' ⚠️' : l.status === 'rejected' ? ' 🛑' : '';
    return `${label} ${bar} ${pct}${reset}${warn}`;
  });
  return '```\n' + lines.join('\n') + '\n```';
}

function progressBar(util: number, width = 12): string {
  const clamped = Math.max(0, Math.min(1, util));
  const filled = Math.round(clamped * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function formatResetTime(secondsEpoch: number): string {
  const d = new Date(secondsEpoch * 1000);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return d.toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

function pickEmbedColor(limits: StoredLimit[]): number {
  let max = 0;
  for (const l of limits) {
    if (l.status === 'rejected') return 0xed4245;
    if (l.utilization > max) max = l.utilization;
  }
  if (max >= 0.9) return 0xed4245;
  if (max >= 0.7) return 0xfee75c;
  return 0x5865f2;
}
