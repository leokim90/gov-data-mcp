// --- 도구 정의 + 공통 디스패처 ---
// stdio(mcp-server.js)와 HTTP(http-server.js) 두 진입점이 공유하는 단일 도구 세트.
// 캐시·요청 로그도 여기서 일괄 처리해 진입점과 무관하게 동일하게 동작한다.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import {
  fetchMssBizList,
  fetchGov24ServiceList,
  fetchGov24ServiceDetail,
  fetchBizinfoPrograms,
  fetchNaraBidList,
  fetchSmesNoticeList,
} from './core/index.js';
import { cacheGet, cacheSet } from './core/cache.js';

// 버전은 package.json에서 읽어 단일 출처 유지 (하드코딩 시 npm version과 어긋남)
export const pkg = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf-8'),
);

// --- 도구 정의: 이름·설명·스키마·핸들러를 한 곳에서 관리 ---
export const tools = [
  {
    name: 'fetch_mss_biz',
    description:
      "Retrieves business support program announcements from Korea's Ministry of SMEs and Startups(중소벤처기업부), including application periods, contact info, and attachments. Requires DATA_GO_KR_SERVICE_KEY.",
    annotations: {
      title: 'Ministry of SMEs and Startups Announcements',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        numOfRows: {
          type: 'number',
          description: '한 번에 가져올 공고 수 (기본 20, 최대 100 권장)',
          default: 20,
        },
        pageNo: {
          type: 'number',
          description: '페이지 번호 (기본 1)',
          default: 1,
        },
      },
    },
    handler: (args) => fetchMssBizList(args || {}),
  },
  {
    name: 'fetch_gov24_services',
    description:
      'Searches public administrative services and benefits on Gov24(정부24) by keyword, e.g. "소상공인"(small business), "청년창업"(youth startup). Requires DATA_GO_KR_SERVICE_KEY.',
    annotations: {
      title: 'Gov24 Public Service Search',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        keyword: {
          type: 'string',
          description: '서비스명 부분일치 검색 키워드 (필수 권장)',
        },
        perPage: { type: 'number', description: '페이지당 건수 (기본 20)', default: 20 },
        page: { type: 'number', description: '페이지 번호 (기본 1)', default: 1 },
      },
      required: ['keyword'],
    },
    handler: (args) => fetchGov24ServiceList(args || {}),
  },
  {
    name: 'fetch_bizinfo_programs',
    description:
      'Retrieves support programs from Bizinfo(기업마당, bizinfo.go.kr), aggregating announcements from NIPA, KISA, and other government-affiliated agencies. Requires BIZINFO_API_KEY.',
    annotations: {
      title: 'Bizinfo Support Program Search',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        searchCnt: {
          type: 'number',
          description: '조회 건수 (기본 20)',
          default: 20,
        },
      },
    },
    handler: (args) => fetchBizinfoPrograms(args || {}),
  },
  {
    name: 'fetch_nara_bids',
    description:
      "Searches public bid announcements on Nara Marketplace(나라장터), Korea's public procurement platform. Supports filtering by type (service/construction/goods/foreign) and keyword. Requires DATA_GO_KR_SERVICE_KEY.",
    annotations: {
      title: 'Nara Marketplace Bid Search',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        numOfRows: { type: 'number', description: '조회 건수 (기본 20)', default: 20 },
        pageNo: { type: 'number', description: '페이지 번호 (기본 1)', default: 1 },
        type: {
          type: 'string',
          enum: ['Servc', 'Cnstwk', 'Thng', 'Frgcpt'],
          description: '공고 유형 — Servc(용역, 기본) / Cnstwk(공사) / Thng(물품) / Frgcpt(외자)',
          default: 'Servc',
        },
        keyword: { type: 'string', description: '공고명 키워드 검색 (선택)' },
        inqryBgnDt: {
          type: 'string',
          description: '조회 시작일시 YYYYMMDDHHMM (선택)',
        },
        inqryEndDt: {
          type: 'string',
          description: '조회 종료일시 YYYYMMDDHHMM (선택)',
        },
      },
    },
    handler: (args) => fetchNaraBidList(args || {}),
  },
  {
    name: 'fetch_smes_notices',
    description:
      'Retrieves affiliated-agency announcements from SMES24(중소벤처24, smes.go.kr), automatically excluding notices past their deadline. Requires SMES_API_KEY.',
    annotations: {
      title: 'SMES24 Notice Search',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        numOfRows: { type: 'number', description: '조회 건수 (기본 20)', default: 20 },
        pageNo: { type: 'number', description: '페이지 번호 (기본 1)', default: 1 },
      },
    },
    handler: (args) => fetchSmesNoticeList(args || {}),
  },
  {
    name: 'fetch_gov24_service_detail',
    description:
      'Retrieves detailed information for a Gov24(정부24) public service — eligibility, required documents, and support amount — using the serviceId returned by fetch_gov24_services. Requires DATA_GO_KR_SERVICE_KEY.',
    annotations: {
      title: 'Gov24 Public Service Detail',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        serviceId: { type: 'string', description: '서비스ID (fetch_gov24_services 결과의 serviceId 값)' },
      },
      required: ['serviceId'],
    },
    handler: (args) => fetchGov24ServiceDetail(args || {}),
  },
];

// --- 도구별 캐시 TTL ---
// 공고류는 하루 단위로 갱신되므로 1h, 정부24 검색은 6h, 서비스 상세는 사실상 정적(24h)
const HOUR = 3600 * 1000;
const CACHE_TTL_MS = {
  fetch_mss_biz: 1 * HOUR,
  fetch_gov24_services: 6 * HOUR,
  fetch_gov24_service_detail: 24 * HOUR,
  fetch_bizinfo_programs: 1 * HOUR,
  fetch_nara_bids: 1 * HOUR,
  fetch_smes_notices: 1 * HOUR,
};

// 캐시 키용 안정 직렬화 — 인자 순서가 달라도 같은 요청이면 같은 키
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// 도구 실행 디스패처: 캐시 조회 → 실행 → 캐시 저장 → stderr 한 줄 JSON 로그
export async function callTool(name, args = {}) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  }

  const started = Date.now();
  let cacheHit = false;
  let ok = true;
  try {
    const cacheKey = `${name}:${stableStringify(args)}`;
    let result = cacheGet(cacheKey);
    if (result !== undefined) {
      cacheHit = true;
    } else {
      result = await tool.handler(args);
      // 성공 결과만 캐시 (에러는 캐시하지 않음)
      cacheSet(cacheKey, result, CACHE_TTL_MS[name] ?? 1 * HOUR);
    }
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    ok = false;
    return { isError: true, content: [{ type: 'text', text: `${name} 실행 실패: ${err.message}` }] };
  } finally {
    // stdout은 stdio JSON-RPC 전용 — 로그는 반드시 stderr
    process.stderr.write(
      `${JSON.stringify({ ts: new Date().toISOString(), tool: name, ms: Date.now() - started, cacheHit, ok })}\n`,
    );
  }
}

// MCP Server 인스턴스 생성 — stdio는 1회, HTTP 스테이트리스는 요청마다 호출
export function createMcpServer() {
  const server = new Server(
    { name: 'gov-data-mcp', version: pkg.version },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      annotations,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) =>
    callTool(req.params.name, req.params.arguments || {}),
  );

  return server;
}
