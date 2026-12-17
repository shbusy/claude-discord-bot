import { describe, expect, it, vi } from 'vitest';
import { ChannelType } from 'discord.js';
import { postUsageUpdate } from '../src/bot/events/messageCreate.js';
import { PRIMARY_USAGE_CHANNEL_NAME } from '../src/bot/channelNames.js';
import { clearNotifiedBuckets, clearStoredLimits, recordRateLimit } from '../src/usage/rateLimitStore.js';

const usageMock = vi.hoisted(() => ({ fiveHour: 5, fail: false }));
vi.mock('../src/usage/anthropicUsageApi.js', () => ({
  getAnthropicUsage: async () => usageMock.fail ? null : ({ fiveHour: usageMock.fiveHour, fiveHourResetAt: new Date(Date.now() + 3600_000) }),
}));

describe('usage update posting', () => {
  it('posts session usage and rate-limit info to #a4d-usage', async () => {
    const send = vi.fn();
    const channel = {
      id: 'session-channel',
      guild: {
        channels: {
          cache: [
            { type: ChannelType.GuildText, name: PRIMARY_USAGE_CHANNEL_NAME, send },
          ],
        },
      },
    };

    clearStoredLimits();
    // 첫 호출은 버킷 기준만 잡고 알림하지 않는다
    usageMock.fiveHour = 5;
    await postUsageUpdate(channel as never, { inputTokens: 0, outputTokens: 0 }, undefined);
    expect(send).not.toHaveBeenCalled();

    // 5시간 사용량이 새 10% 구간을 넘으면 알림한다
    usageMock.fiveHour = 25;
    await postUsageUpdate(channel as never, {
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.01,
    }, {
      status: 'limited',
      rateLimitType: 'tokens',
      utilization: 0.8,
      resetsAt: Date.UTC(2026, 0, 1),
    });

    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      embeds: [expect.anything()],
    }));
    const embed = send.mock.calls[0]![0].embeds[0].toJSON();
    expect(embed.title).toBe('📊 세션 사용량');
    expect(embed.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '채널', value: '<#session-channel>' }),
      expect.objectContaining({ name: 'Input', value: '10' }),
      expect.objectContaining({ name: 'Output', value: '5' }),
      expect.objectContaining({ name: 'Cost', value: '$0.0100' }),
      expect.objectContaining({ name: '5시간 사용량', value: expect.stringContaining('25%') }),
    ]));
  });

  it('falls back to unifiedWindows usage bar when the usage API fails', async () => {
    const send = vi.fn();
    const channel = {
      id: 'session-channel',
      guild: { channels: { cache: [{ type: ChannelType.GuildText, name: PRIMARY_USAGE_CHANNEL_NAME, send }] } },
    };
    clearStoredLimits();
    clearNotifiedBuckets();
    usageMock.fail = true;
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const event = (u: number) => ({
      status: 'allowed',
      resetsAt,
      rateLimitType: 'five_hour',
      unifiedWindows: { five_hour: { utilization: u, resetsAt }, seven_day: { utilization: 0.39, resetsAt: resetsAt + 86400 } },
    });

    recordRateLimit(event(0.48));
    await postUsageUpdate(channel as never, { inputTokens: 0, outputTokens: 0 }, event(0.48));
    expect(send).not.toHaveBeenCalled();

    recordRateLimit(event(0.58));
    await postUsageUpdate(channel as never, { inputTokens: 1, outputTokens: 2 }, event(0.58));
    const embed = send.mock.calls[0]![0].embeds[0].toJSON();
    expect(embed.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '5시간 사용량', value: expect.stringContaining('58%') }),
    ]));
    expect(embed.fields.some((f: { name: string }) => f.name === 'Rate limit')).toBe(false);
    usageMock.fail = false;
  });
});
