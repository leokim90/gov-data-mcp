// 캐시(TTL)·사용량 카운터(전역 + 라벨별 캡) 단위테스트 — 외부 API 불필요
import test from 'node:test';
import assert from 'node:assert/strict';

import { cacheGet, cacheSet, cacheSize, _clearCacheForTest } from '../src/core/cache.js';
import {
  LIMITS, sourceFromUrl, assertQuota, recordCall, usageSnapshot, clientSnapshot,
  configureLabelQuotas, parseQuotaPercent, _resetUsageForTest,
} from '../src/core/usage.js';
import { runWithClient, currentClientLabel } from '../src/core/client-context.js';
import { callTool } from '../src/tools.js';

test('cache: set 후 get으로 값 반환', () => {
  _clearCacheForTest();
  cacheSet('k1', { a: 1 }, 1000);
  assert.deepEqual(cacheGet('k1'), { a: 1 });
  assert.equal(cacheSize(), 1);
});

test('cache: TTL 만료 후 undefined', async () => {
  _clearCacheForTest();
  cacheSet('k2', 'v', 10);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(cacheGet('k2'), undefined);
});

test('cache: 없는 키는 undefined', () => {
  _clearCacheForTest();
  assert.equal(cacheGet('none'), undefined);
});

test('usage: URL → 소스 판별', () => {
  assert.equal(sourceFromUrl('https://apis.data.go.kr/1421000/mssBizService_v2/getbizList_v2?x=1'), 'datago');
  // odcloud(정부24)도 data.go.kr 키/쿼터로 합산
  assert.equal(sourceFromUrl('https://api.odcloud.kr/api/gov24/v3/serviceList'), 'datago');
  assert.equal(sourceFromUrl('https://www.bizinfo.go.kr/uss/rss/bizinfoApi.do'), 'bizinfo');
  assert.equal(sourceFromUrl('https://www.smes.go.kr/fnct/apiReqst/extPblancInfo'), 'smes');
  assert.equal(sourceFromUrl('https://example.com/'), null);
});

test('usage: 한도 도달 시 명확한 메시지로 throw', () => {
  _resetUsageForTest();
  // bizinfo 한도까지 채운 뒤 검사 — 다음 호출은 차단돼야 한다
  for (let i = 0; i < LIMITS.bizinfo; i += 1) recordCall('bizinfo');
  assert.throws(() => assertQuota('bizinfo'), /일일 호출 한도/);
  // data.go.kr 카운터는 독립적으로 통과
  assert.doesNotThrow(() => assertQuota('datago'));
  _resetUsageForTest();
});

test('usage: 스냅샷 형태 확인', () => {
  _resetUsageForTest();
  recordCall('datago');
  const snap = usageSnapshot();
  assert.equal(snap.datago.used, 1);
  assert.equal(snap.datago.limit, LIMITS.datago);
  assert.equal(snap.bizinfo.used, 0);
  assert.equal(snap.smes.used, 0);
  assert.match(snap.date, /^\d{4}-\d{2}-\d{2}$/);
  _resetUsageForTest();
});

test('usage: 라벨 캡 도달해도 다른 라벨은 통과 (굶김 방지 핵심)', () => {
  _resetUsageForTest();
  configureLabelQuotas(new Map([['playmcp', 25]])); // datago 8000의 25% = 2000
  const cap = Math.floor(LIMITS.datago * 0.25);
  runWithClient('playmcp', () => {
    for (let i = 0; i < cap; i += 1) recordCall('datago');
  });
  runWithClient('playmcp', () => {
    assert.throws(() => assertQuota('datago'), /'playmcp' 라벨의/);
  });
  // 회사 커넥터(default)는 영향 없음 — 이 한 줄이 이 기능의 존재 이유
  runWithClient('default', () => {
    assert.doesNotThrow(() => assertQuota('datago'));
  });
  // 전역 한도에는 두 라벨 합이 반영돼 있다 (두 한도가 동시에 성립)
  assert.equal(usageSnapshot().datago.used, cap);
  _resetUsageForTest();
});

test('usage: 라벨 캡은 소스별로 독립', () => {
  _resetUsageForTest();
  configureLabelQuotas(new Map([['playmcp', 25]])); // bizinfo 1000의 25% = 250
  const bizCap = Math.floor(LIMITS.bizinfo * 0.25);
  runWithClient('playmcp', () => {
    for (let i = 0; i < bizCap; i += 1) recordCall('bizinfo');
    assert.throws(() => assertQuota('bizinfo'), /'playmcp' 라벨의/);
    // 다른 소스(datago)는 아직 캡에 안 닿았으니 통과해야 한다
    assert.doesNotThrow(() => assertQuota('datago'));
  });
  _resetUsageForTest();
});

test('usage: 캡 미지정 라벨은 전역 한도까지 무제한', () => {
  _resetUsageForTest();
  configureLabelQuotas(new Map([['playmcp', 1]])); // playmcp만 캡, default는 무관
  runWithClient('default', () => {
    for (let i = 0; i < 50; i += 1) recordCall('datago');
    assert.doesNotThrow(() => assertQuota('datago'));
  });
  _resetUsageForTest();
});

test('usage: 컨텍스트 없는 호출은 local로 귀속', () => {
  _resetUsageForTest();
  recordCall('datago'); // runWithClient 밖 — stdio/테스트 상황과 동일
  assert.equal(currentClientLabel(), 'local');
  assert.equal(clientSnapshot().labels.local.calls.datago.used, 1);
  _resetUsageForTest();
});

test('usage: 컨텍스트가 await 경계를 넘어 전파된다', async () => {
  _resetUsageForTest();
  await runWithClient('finance', async () => {
    await new Promise((r) => setTimeout(r, 5));
    recordCall('datago');
    assert.equal(currentClientLabel(), 'finance');
  });
  assert.equal(usageSnapshot().datago.used, 1);
  assert.equal(clientSnapshot().labels.finance.calls.datago.used, 1);
  // 컨텍스트 밖으로 나오면 라벨이 새지 않는다
  assert.equal(currentClientLabel(), 'local');
  _resetUsageForTest();
});

test('usage: 라벨별 합계 === 전역 소스 카운터 (원장 불변식)', () => {
  _resetUsageForTest();
  runWithClient('a', () => recordCall('datago'));
  runWithClient('b', () => { recordCall('datago'); recordCall('datago'); });
  recordCall('datago'); // local
  const snap = clientSnapshot();
  const sum = Object.values(snap.labels).reduce((acc, l) => acc + l.calls.datago.used, 0);
  assert.equal(sum, usageSnapshot().datago.used);
  _resetUsageForTest();
});

test('usage: parseQuotaPercent 검증', () => {
  assert.equal(parseQuotaPercent('25%').ok, true);
  assert.equal(parseQuotaPercent('25%').pct, 25);
  assert.equal(parseQuotaPercent('25').ok, false); // % 없이는 절대 호출 수인지 모호 → 거부
  assert.equal(parseQuotaPercent('0%').ok, false); // 1 미만 거부
  assert.equal(parseQuotaPercent('101%').ok, false); // 100 초과 거부
  assert.equal(parseQuotaPercent('abc').ok, false);
});

test('cache: 캐시 키에 라벨이 섞이지 않는다 (라벨별 캐시 분할 방지)', async () => {
  _clearCacheForTest();
  _resetUsageForTest();
  const realFetch = globalThis.fetch;
  const realKey = process.env.DATA_GO_KR_SERVICE_KEY;
  try {
    process.env.DATA_GO_KR_SERVICE_KEY = 'dummy';
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => '<response><totalCount>0</totalCount></response>',
    });
    await runWithClient('playmcp', () => callTool('fetch_mss_biz', { numOfRows: 1 }));
    const afterFirst = usageSnapshot().datago.used; // 1
    await runWithClient('default', () => callTool('fetch_mss_biz', { numOfRows: 1 }));
    // 다른 라벨이 같은 인자로 호출 → 캐시 히트여야 한다. 상류 호출이 늘면 캐시가 라벨별로
    // 쪼개졌다는 뜻이고, 그건 이 기능이 총 소비량을 오히려 늘리고 있다는 신호다.
    assert.equal(usageSnapshot().datago.used, afterFirst);
    assert.equal(cacheSize(), 1);
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.DATA_GO_KR_SERVICE_KEY;
    else process.env.DATA_GO_KR_SERVICE_KEY = realKey;
    _clearCacheForTest();
    _resetUsageForTest();
  }
});
