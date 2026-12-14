import { afterEach, describe, expect, it } from 'vitest';
import { clearStoredLimits, getStoredLimits, recordRateLimit } from '../src/usage/rateLimitStore.js';

const future = () => Math.floor(Date.now() / 1000) + 3600;

describe('rateLimitStore', () => {
  afterEach(() => clearStoredLimits());

  it('reads utilization from unifiedWindows when top-level is missing', () => {
    const r5 = future();
    const r7 = future() + 100;
    recordRateLimit({
      status: 'allowed',
      resetsAt: r5,
      rateLimitType: 'five_hour',
      unifiedWindows: { five_hour: { utilization: 0.32, resetsAt: r5 }, seven_day: { utilization: 0.06, resetsAt: r7 } },
    });
    const byType = Object.fromEntries(getStoredLimits().map((l) => [l.rateLimitType, l]));
    expect(byType.five_hour?.utilization).toBe(0.32);
    expect(byType.seven_day?.utilization).toBe(0.06);
    expect(byType.seven_day?.resetsAt).toBe(r7);
  });

  it('drops limits whose reset time has passed', () => {
    recordRateLimit({ status: 'allowed_warning', resetsAt: 1000, rateLimitType: 'seven_day', utilization: 0.82 });
    expect(getStoredLimits()).toEqual([]);
  });
});
