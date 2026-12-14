export type RateLimitType =
  | 'five_hour'
  | 'seven_day'
  | 'seven_day_opus'
  | 'seven_day_sonnet'
  | 'overage';

export interface StoredLimit {
  rateLimitType: RateLimitType;
  status: string;
  utilization: number;
  resetsAt?: number;
  isUsingOverage?: boolean;
  capturedAt: number;
}

const KNOWN_TYPES: ReadonlySet<RateLimitType> = new Set([
  'five_hour',
  'seven_day',
  'seven_day_opus',
  'seven_day_sonnet',
  'overage',
]);

const store = new Map<RateLimitType, StoredLimit>();

/** 마지막으로 알림을 보낸 10% 버킷 (0~9: 0~90%) */
const lastNotifiedBucket = new Map<RateLimitType, number>();

/**
 * 해당 타입의 utilization이 10% 구간을 새로 넘었으면 true 반환 후 버킷 업데이트.
 * 처음 기록되거나 구간이 올라갔을 때만 true.
 */
export function shouldNotifyBucket(type: RateLimitType): boolean {
  const current = store.get(type);
  if (!current) return false;
  const currentBucket = Math.floor(current.utilization * 10);
  if (!lastNotifiedBucket.has(type)) {
    // 처음 기록 시: 현재 버킷으로 초기화만 하고 알림 없음 (재시작 false positive 방지)
    lastNotifiedBucket.set(type, currentBucket);
    return false;
  }
  const lastBucket = lastNotifiedBucket.get(type)!;
  if (currentBucket > lastBucket) {
    lastNotifiedBucket.set(type, currentBucket);
    return true;
  }
  // 창이 리셋되어 사용량이 내려가면 기준도 내려야 다음 구간 알림이 다시 뜬다
  if (currentBucket < lastBucket) lastNotifiedBucket.set(type, currentBucket);
  return false;
}

export function clearNotifiedBuckets(): void {
  lastNotifiedBucket.clear();
}

export function recordRateLimit(info: unknown): void {
  if (!info || typeof info !== 'object') return;
  const i = info as {
    rateLimitType?: string;
    utilization?: number;
    status?: string;
    resetsAt?: number;
    isUsingOverage?: boolean;
    overageStatus?: string;
    overageResetsAt?: number;
    unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number } | undefined>;
  };

  const primary = i.rateLimitType as RateLimitType | undefined;
  const windows = i.unifiedWindows ?? {};

  // 최신 CLI는 top-level utilization을 빼고 unifiedWindows에 창별 값을 실어 보낸다.
  // 이벤트에 실린 모든 창을 갱신해야 이전 이벤트의 값이 남아 있지 않는다.
  for (const [type, w] of Object.entries(windows)) {
    if (!w || !KNOWN_TYPES.has(type as RateLimitType) || type === primary) continue;
    if (typeof w.utilization !== 'number') continue;
    // 같은 창(리셋 시각 동일)이면 이전 경고 상태는 유지한다
    const prev = store.get(type as RateLimitType);
    store.set(type as RateLimitType, {
      rateLimitType: type as RateLimitType,
      status: prev && prev.resetsAt === w.resetsAt ? prev.status : 'allowed',
      utilization: w.utilization,
      resetsAt: w.resetsAt,
      isUsingOverage: i.isUsingOverage,
      capturedAt: Date.now(),
    });
  }

  if (primary && KNOWN_TYPES.has(primary)) {
    const w = windows[primary];
    store.set(primary, {
      rateLimitType: primary,
      status: i.status ?? 'unknown',
      utilization: i.utilization ?? w?.utilization ?? 0,
      resetsAt: i.resetsAt ?? w?.resetsAt,
      isUsingOverage: i.isUsingOverage,
      capturedAt: Date.now(),
    });
  }

  if (typeof i.overageStatus === 'string' && typeof i.overageResetsAt === 'number') {
    store.set('overage', {
      rateLimitType: 'overage',
      status: i.overageStatus,
      utilization: i.isUsingOverage ? 1 : 0,
      resetsAt: i.overageResetsAt,
      isUsingOverage: i.isUsingOverage,
      capturedAt: Date.now(),
    });
  }
}

const TYPE_ORDER: RateLimitType[] = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'overage'];

export function getStoredLimits(): StoredLimit[] {
  const nowSec = Date.now() / 1000;
  return TYPE_ORDER.flatMap((t) => {
    const v = store.get(t);
    if (!v) return [];
    // 리셋 시각이 지난 값은 더 이상 유효하지 않다 (지난 주 경고가 계속 뜨는 문제 방지)
    if (v.resetsAt != null && v.resetsAt <= nowSec) {
      store.delete(t);
      return [];
    }
    return [v];
  });
}

export function clearStoredLimits(): void {
  store.clear();
}
