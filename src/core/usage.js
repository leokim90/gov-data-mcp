// --- 일일 API 사용량 카운터 (라벨별 분리) ---
// 공용 키 배포 시 쿼터 소진을 감지·차단한다 (조용한 실패 금지).
// data.go.kr 실제 한도: 개발계정 기능당 10,000/일 — 여유분을 남기고 낮게 잡는다.
// bizinfo/smes는 공식 쿼터 미공개 — 보수적으로 1,000/일로 시작, 카운터 보고 조정.
import { currentClientLabel } from './client-context.js';

export const LIMITS = { datago: 8000, bizinfo: 1000, smes: 1000 };
const SOURCES = Object.keys(LIMITS);

const SOURCE_LABEL = {
  datago: 'data.go.kr',
  bizinfo: '기업마당',
  smes: '중소벤처24',
};

// --- 라벨×소스 원장: 유일한 진실의 원천 ---
// 전역 소스 합계를 별도로 저장하지 않고 라벨 합(totalFor)으로 유도한다.
// 두 벌을 따로 유지하면 언젠가 어긋나고, "라벨 합계와 전역이 왜 다른가"를 디버깅하게 된다.
// 라벨 수는 토큰 레지스트리 크기(수 개~수십 개)로 묶여 있어 합산 비용은 무시할 수준이다.
const state = {
  date: null,
  byLabel: new Map(), // label -> { requests, calls: { datago, bizinfo, smes } }
};

// 라벨별 하드 캡(전역 한도 대비 백분율, 1~100). 날짜 롤오버로 지워지지 않는 "설정"이라 분리.
// 미등록 라벨 = 캡 없음 = 전역 한도까지 무제한 (기본값, 기존 배포 무중단 원칙).
let labelCapPct = new Map();

function todayKST() {
  // sv-SE 로케일은 YYYY-MM-DD 형식을 반환
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date());
}

function emptyCalls() {
  return { datago: 0, bizinfo: 0, smes: 0 };
}

function bucket(label) {
  let b = state.byLabel.get(label);
  if (!b) {
    b = { requests: 0, calls: emptyCalls() };
    state.byLabel.set(label, b);
  }
  return b;
}

function totalFor(source) {
  let n = 0;
  for (const b of state.byLabel.values()) n += b.calls[source];
  return n;
}

// 캡 = 전역 한도 × 비율 (내림). 미설정 라벨은 null = 무제한.
function capFor(source, label) {
  const pct = labelCapPct.get(label);
  return pct === undefined ? null : Math.floor(LIMITS[source] * pct / 100);
}

function rollover() {
  const today = todayKST();
  if (state.date !== today) {
    state.date = today;
    state.byLabel = new Map();
  }
}

// 요청 URL → 사용량 집계 소스 판별 (해당 없으면 null)
// odcloud(정부24)는 data.go.kr 인프라 — 같은 키/쿼터라 datago로 합산한다
export function sourceFromUrl(url) {
  if (url.includes('apis.data.go.kr') || url.includes('api.odcloud.kr')) return 'datago';
  if (url.includes('bizinfo.go.kr')) return 'bizinfo';
  if (url.includes('smes.go.kr')) return 'smes';
  return null;
}

// 한도 도달 시 명확한 메시지로 throw — 도구 핸들러가 잡아 isError로 반환.
// label 기본값은 현재 요청의 AsyncLocalStorage 컨텍스트 — 호출부(utils.js)는 그대로 두 개 인자 없이 호출한다.
export function assertQuota(source, label = currentClientLabel()) {
  rollover();
  // 1) 전역 한도 우선 — 실제 상류(data.go.kr 등) 한도 방어. 여기 걸리면 모든 라벨이 함께 막힌다.
  const used = totalFor(source);
  if (used >= LIMITS[source]) {
    throw new Error(
      `${SOURCE_LABEL[source]} 일일 호출 한도(${LIMITS[source].toLocaleString()}회) 도달 — ` +
      `KST 자정 이후 다시 시도하거나 관리자에게 쿼터 증량을 요청하세요`,
    );
  }
  // 2) 라벨별 하드 캡 — 한 클라이언트(예: 공개 PlayMCP 트래픽)가 다른 라벨의 몫까지
  //    잠식(starvation)하는 것을 막는다. 전역 잔여량을 함께 알려줘 "나만 막힌 건지 전체가 막힌 건지"를 구분하게 한다.
  const cap = capFor(source, label);
  if (cap !== null && bucket(label).calls[source] >= cap) {
    throw new Error(
      `'${label}' 라벨의 ${SOURCE_LABEL[source]} 일일 한도(${cap.toLocaleString()}회) 도달 — ` +
      `KST 자정 이후 초기화됩니다. 전체 한도는 ${used.toLocaleString()}/${LIMITS[source].toLocaleString()}회 사용 중입니다`,
    );
  }
}

export function recordCall(source, label = currentClientLabel()) {
  rollover();
  bucket(label).calls[source] += 1;
}

// HTTP 요청(POST) 수 카운터 — 실제 상류 호출(calls)과 다른 값이다.
// 이 둘의 비율이 라벨별 캐시 효율 신호(요청은 많은데 호출이 적으면 캐시를 잘 타고 있다는 뜻).
export function recordRequest(label) {
  rollover();
  bucket(label).requests += 1;
}

// http-server.js가 기동 시 LABEL_QUOTAS 파싱 결과를 주입한다.
export function configureLabelQuotas(map) {
  labelCapPct = new Map(map);
}

// "25%" 형식 검증 — 순수 함수, throw/exit 없음 (usage.js는 npm 라이브러리 진입점(src/index.js)이
// 재export하므로 여기서 프로세스를 종료시키면 라이브러리 사용자까지 죽는다).
// '%'를 강제하는 이유: "25"가 25회인지 25%인지 모호하고, 잘못 읽히면 조용히 어긋난 캡이 걸린다.
export function parseQuotaPercent(raw) {
  const m = String(raw).trim().match(/^(\d{1,3})%$/);
  if (!m) {
    return {
      ok: false,
      reason: '1~100 사이 백분율("25%")이어야 합니다 — 소스별 한도(8000/1000/1000)가 달라 절대 호출 수는 받지 않습니다.',
    };
  }
  const pct = Number(m[1]);
  if (pct < 1 || pct > 100) {
    return { ok: false, reason: `백분율은 1~100 범위여야 합니다(입력: ${pct}).` };
  }
  return { ok: true, pct };
}

// /healthz 노출용 스냅샷 — 기존 형태를 그대로 유지한다 (외부 모니터링·테스트가 이 형태에 의존)
export function usageSnapshot() {
  rollover();
  return {
    date: state.date,
    datago: { used: totalFor('datago'), limit: LIMITS.datago },
    bizinfo: { used: totalFor('bizinfo'), limit: LIMITS.bizinfo },
    smes: { used: totalFor('smes'), limit: LIMITS.smes },
  };
}

// 라벨×소스 조인 뷰 — 어느 라벨이 얼마나 썼는지, 캡이 얼마인지 한 번에 보여준다.
// (조용한 굶김을 /healthz만 보고 확인할 수 있는 유일한 뷰)
export function clientSnapshot() {
  rollover();
  const labels = {};
  for (const [label, b] of state.byLabel) {
    const pct = labelCapPct.get(label);
    labels[label] = {
      requests: b.requests,
      cap: pct === undefined ? null : `${pct}%`,
      calls: Object.fromEntries(SOURCES.map((s) => [s, {
        used: b.calls[s],
        limit: pct === undefined ? LIMITS[s] : Math.floor(LIMITS[s] * pct / 100),
      }])),
    };
  }
  return { date: state.date, labels };
}

// 테스트 전용: 카운터·캡 설정 초기화 (캡을 설정하는 테스트가 다음 테스트로 새지 않도록 함께 리셋)
export function _resetUsageForTest() {
  state.date = todayKST();
  state.byLabel = new Map();
  labelCapPct = new Map();
}
