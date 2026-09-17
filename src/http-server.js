#!/usr/bin/env node
// --- 한국 정부 공공데이터 MCP 서버 (HTTP 진입점, Streamable HTTP) ---
// 원격 배포용: 팀원은 Claude Desktop 커스텀 커넥터에 URL만 등록하면 된다.
// 스테이트리스 모드 — 요청마다 Server+Transport를 새로 만들어 세션 관리 없이 처리
import { createHash, timingSafeEqual } from 'node:crypto';

import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { loadDotEnv } from './env.js';
import { createMcpServer, callTool, pkg } from './tools.js';
import {
  usageSnapshot, clientSnapshot, configureLabelQuotas, parseQuotaPercent, recordRequest,
} from './core/usage.js';
import { runWithClient, NO_CLIENT_LABEL } from './core/client-context.js';
import { cacheSize } from './core/cache.js';

loadDotEnv();

// --- 인증 토큰 로딩: AUTH_TOKEN(단일, 기존) + AUTH_TOKENS(다중, 부서 배포용) 병행 ---
// AUTH_TOKENS 형식: "finance:토큰값,sales:토큰값" — 부서별 발급/회수 + 라벨별 사용량 집계용.
// 기존 AUTH_TOKEN은 'default' 라벨로 계속 동작한다 (하위호환 — 이미 배포된 토큰 회수 불필요).
function sha256(value) {
  return createHash('sha256').update(String(value)).digest();
}

// 타이밍 공격 방지: 해시 후 고정 시간 비교 (기존 tokenMatches 방식 유지)
const tokenRegistry = []; // { label, hash }

const AUTH_TOKEN = process.env.AUTH_TOKEN;
if (AUTH_TOKEN) {
  tokenRegistry.push({ label: 'default', hash: sha256(AUTH_TOKEN) });
}

const rawAuthTokens = (process.env.AUTH_TOKENS || '').trim();
if (rawAuthTokens) {
  for (const entry of rawAuthTokens.split(',')) {
    const item = entry.trim();
    if (!item) continue;
    // 첫 콜론 기준 분리 — 토큰 값에 콜론이 있어도 라벨은 깨지지 않는다
    const sep = item.indexOf(':');
    if (sep <= 0 || sep === item.length - 1) {
      // 라벨 없는 토큰은 사용량 귀속이 불가능 → 조용히 넘기지 않고 기동 거부 (설정 실수를 크게 알림)
      console.error(`[gov-data-mcp] AUTH_TOKENS 형식 오류("${item}") — "라벨:토큰" 콤마 구분 형식이어야 합니다. 기동을 거부합니다.`);
      process.exit(1);
    }
    const label = item.slice(0, sep).trim();
    const token = item.slice(sep + 1).trim();
    if (label === 'default' || label === NO_CLIENT_LABEL || tokenRegistry.some((t) => t.label === label)) {
      // 라벨 중복이면 /healthz 사용량 집계가 섞인다 → 기동 거부
      // ('default'는 AUTH_TOKEN, NO_CLIENT_LABEL('local')은 stdio/컨텍스트 없는 호출 예약)
      console.error(`[gov-data-mcp] AUTH_TOKENS 라벨 중복("${label}") — 라벨은 고유해야 합니다 ('default'/'${NO_CLIENT_LABEL}'는 예약어). 기동을 거부합니다.`);
      process.exit(1);
    }
    tokenRegistry.push({ label, hash: sha256(token) });
  }
}

// 토큰이 하나도 없으면 공용 키가 무인증 공개되므로 기동 자체를 거부한다 (기존 동작 유지)
if (tokenRegistry.length === 0) {
  console.error('[gov-data-mcp] AUTH_TOKEN/AUTH_TOKENS 미설정 — 무인증 공개를 막기 위해 기동을 거부합니다. (생성: openssl rand -hex 24)');
  process.exit(1);
}

// --- 라벨별 하드 캡(LABEL_QUOTAS) ---
// PlayMCP(공개 마켓플레이스) 같은 미신뢰 트래픽이 회사 커넥터의 쿼터를 잠식하지 못하게 막는다.
// 모두 같은 API 키를 쓰므로 분리는 소프트웨어에서만 가능하다.
// 형식: "playmcp:25%,sales:15%" — 절대 호출 수가 아니라 백분율인 이유는 소스별 전역 한도가
// 8000/1000/1000으로 제각각이라 같은 숫자가 소스마다 다른 의미를 갖기 때문이다.
// (예: "2000"은 datago 25%지만 bizinfo/smes에선 한도의 2배 — 그쪽 굶김을 전혀 못 막는다.)
const rawLabelQuotas = (process.env.LABEL_QUOTAS || '').trim();
const labelQuotas = new Map();
if (rawLabelQuotas) {
  for (const entry of rawLabelQuotas.split(',')) {
    const item = entry.trim();
    if (!item) continue;
    const sep = item.indexOf(':');
    if (sep <= 0 || sep === item.length - 1) {
      console.error(`[gov-data-mcp] LABEL_QUOTAS 형식 오류("${item}") — "라벨:비율%" 콤마 구분 형식이어야 합니다. 기동을 거부합니다.`);
      process.exit(1);
    }
    const label = item.slice(0, sep).trim();
    const value = item.slice(sep + 1).trim();
    // 등록 안 된 라벨에 캡을 걸면 그 캡은 영원히 발동하지 않는다 — 오타의 전형적 증상이고,
    // 정작 막으려던 라벨이 무제한으로 도는 상태다. AUTH_TOKENS 라벨 중복과 같은 급으로 취급한다.
    if (!tokenRegistry.some((t) => t.label === label)) {
      console.error(`[gov-data-mcp] LABEL_QUOTAS 미등록 라벨("${label}") — AUTH_TOKEN/AUTH_TOKENS에 등록된 라벨만 지정할 수 있습니다. 기동을 거부합니다.`);
      process.exit(1);
    }
    if (labelQuotas.has(label)) {
      console.error(`[gov-data-mcp] LABEL_QUOTAS 라벨 중복("${label}") — 어느 값이 적용될지 모호합니다. 기동을 거부합니다.`);
      process.exit(1);
    }
    const parsed = parseQuotaPercent(value);
    if (!parsed.ok) {
      console.error(`[gov-data-mcp] LABEL_QUOTAS 값 오류("${label}:${value}") — ${parsed.reason} 기동을 거부합니다.`);
      process.exit(1);
    }
    labelQuotas.set(label, parsed.pct);
  }
}
configureLabelQuotas(labelQuotas);

// 캡 미설정 라벨은 무제한(전역 한도까지)이 기본 동작 — 무설정 배포가 기존과 바이트 동일하게
// 움직이도록 하기 위함. 대신 조용히 새지 않도록 기동 로그에서 눈에 띄게 경고한다.
if (rawLabelQuotas) {
  const uncapped = tokenRegistry.map((t) => t.label).filter((l) => !labelQuotas.has(l));
  if (uncapped.length) {
    console.error(`[gov-data-mcp] 경고: 캡 미설정 라벨(${uncapped.join(', ')}) — 전역 한도까지 무제한 사용 가능합니다.`);
  }
  // 캡 합계가 100%를 넘어도 기동은 막지 않는다 — 캡은 '예약'이 아니라 '굶김 방지선'이라
  // 오버커밋이 정상이다(한 라벨이 자기 몫을 안 쓰면 그 여유는 다른 라벨도 쓸 수 있어야 한다).
  const totalPct = [...labelQuotas.values()].reduce((a, b) => a + b, 0);
  if (totalPct > 100) {
    console.error(`[gov-data-mcp] 경고: LABEL_QUOTAS 합계 ${totalPct}% — 오버커밋 상태입니다 (라벨들이 동시에 몰리면 서로 caps에 먼저 걸릴 수 있음).`);
  }
}

const PORT = Number(process.env.PORT || 8787);

// --- 캐시 워밍 백그라운드 잡 ---
// 일부 상류 API(특히 중기부 mss_biz)가 3~8초까지 걸려 PlayMCP의 p99 3,000ms 요건을
// 넘길 수 있다. 캐시(도구별 TTL 1시간)가 있으니 실사용 요청이 오기 전에 백그라운드에서
// 기본 인자로 미리 채워두면, 실제 사용자는 대부분 캐시 히트로 즉시 응답받는다.
// CACHE_WARM_TOOLS(선택, 콤마 구분 도구명)로 켠다 — 미설정 시 기존과 동일(워밍 없음),
// 테스트 스위트는 이 env를 설정하지 않으므로 실 API 호출 없이 그대로 통과한다.
// 주의: 필수 인자가 있는 도구(fetch_gov24_services의 keyword, fetch_gov24_service_detail의
// serviceId)는 인자 없이 warmup할 수 없다 — 그런 도구는 여기 넣지 말 것.
// 주의2: 실사용 요청이 기본 인자와 다른 numOfRows/keyword 등을 쓰면 캐시 키가 달라
// 워밍 효과가 없다 — 이건 "가장 흔한 기본 호출"만 커버하는 근사적 완화책이다.
const warmTools = (process.env.CACHE_WARM_TOOLS || '').split(',').map((s) => s.trim()).filter(Boolean);
const WARM_INTERVAL_MS = 50 * 60 * 1000; // 캐시 TTL(1시간)보다 짧게 — 실제 만료 전에 항상 갱신

async function warmCache() {
  for (const name of warmTools) {
    try {
      await callTool(name, {});
    } catch (err) {
      console.error(`[gov-data-mcp] 캐시 워밍 실패(${name}): ${err.message}`);
    }
  }
}

if (warmTools.length) {
  console.error(`[gov-data-mcp] 캐시 워밍 활성화: ${warmTools.join(', ')} (${WARM_INTERVAL_MS / 60000}분 주기)`);
  warmCache(); // 기동 직후 1회 즉시 실행 — 재시작 직후 첫 사용자가 콜드 캐시를 만나지 않도록
  setInterval(warmCache, WARM_INTERVAL_MS);
}

// 토큰 대조: 일치하면 라벨 반환, 아니면 null — 라벨은 사용량 집계에 쓰인다
function matchToken(candidate) {
  if (!candidate) return null;
  const candidateHash = sha256(candidate);
  for (const { label, hash } of tokenRegistry) {
    if (timingSafeEqual(candidateHash, hash)) return label;
  }
  return null;
}

function unauthorized(res) {
  res.status(401).json({
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Unauthorized: 유효한 토큰이 필요합니다' },
    id: null,
  });
}

// MCP 요청 처리 — 스테이트리스: 요청마다 새 인스턴스 (세션 ID 없음).
// ⚠ Server·transport가 routeMcp의 runWithClient(label, ...) 컨텍스트 "안에서" 생성되기 때문에
//   이 요청이 만드는 모든 프로미스 체인(도구 호출 → fetchWithTimeout)이 라벨을 상속한다.
//   sessionIdGenerator를 설정해 세션 재사용 모드로 바꾸면 이 전제가 깨진다 —
//   Transport가 요청 A의 컨텍스트에서 만들어져 이후 요청 B의 호출까지 A로 잘못 귀속된다.
async function handleMcp(req, res) {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  // 이 콜백은 res 이벤트 루프 시점에 실행되어 요청 컨텍스트 밖일 수 있다 —
  // 여기서 쿼터/라벨 관련 기록을 하지 말 것 (currentClientLabel()이 'local'로 보일 수 있음).
  res.on('close', () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error(`[gov-data-mcp] MCP 요청 처리 실패: ${err.message}`);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
}

// 인증 통과 후 메서드 라우팅 — 스테이트리스라 GET(SSE)/DELETE(세션 종료)는 불필요
// 실제 MCP 처리(POST)만 라벨별 사용량에 집계한다 (405 오호출은 제외)
function routeMcp(req, res, label) {
  if (req.method === 'POST') {
    recordRequest(label);
    // 라벨을 AsyncLocalStorage 컨텍스트에 실어 core 모듈 시그니처·캐시 키를 건드리지 않고
    // 쿼터 집계 지점(core/usage.js)까지 전달한다.
    return runWithClient(label, () => handleMcp(req, res));
  }
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method Not Allowed — POST만 지원합니다' },
    id: null,
  });
}

const app = express();
app.use(express.json({ limit: '1mb' }));

// 헬스체크: 배포 확인 + 사용량 모니터링 (증량 신청·헤비 라벨 식별 근거)
app.get('/healthz', (_req, res) => {
  const clients = clientSnapshot();
  res.json({
    ok: true,
    version: pkg.version,
    uptime: Math.round(process.uptime()),
    usage: usageSnapshot(),
    // 하위호환 투영: clients.counts[라벨] = MCP POST 요청 수 (기존과 동일한 의미·형태)
    clients: {
      date: clients.date,
      counts: Object.fromEntries(Object.entries(clients.labels).map(([l, v]) => [l, v.requests])),
    },
    // 신규: 라벨별 실제 상류 API 소비량 + 캡. 기존 소비처는 이 키를 무시한다.
    labels: clients.labels,
    cacheEntries: cacheSize(),
  });
});

// 방식 1: Authorization: Bearer <token> 헤더
app.all('/mcp', (req, res) => {
  const bearer = (req.headers.authorization || '').match(/^Bearer (.+)$/)?.[1];
  const label = matchToken(bearer);
  if (!label) return unauthorized(res);
  routeMcp(req, res, label);
});

// 방식 2: 경로 토큰 — 헤더 설정을 지원하지 않는 클라이언트 대비
app.all('/t/:token/mcp', (req, res) => {
  const label = matchToken(req.params.token);
  if (!label) return unauthorized(res);
  routeMcp(req, res, label);
});

app.listen(PORT, () => {
  // 캡 설정 실수(토큰만 추가하고 LABEL_QUOTAS를 깜빡)를 배포 로그에서 바로 눈에 띄게 한다
  const labelSummary = tokenRegistry
    .map((t) => `${t.label}=${labelQuotas.has(t.label) ? `${labelQuotas.get(t.label)}%` : '무제한'}`)
    .join(', ');
  console.error(`[gov-data-mcp] HTTP 서버 시작 — port ${PORT}, 토큰 ${tokenRegistry.length}개(${labelSummary}), 엔드포인트 /mcp (Bearer) · /t/<token>/mcp`);
});
