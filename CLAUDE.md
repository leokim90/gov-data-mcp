# gov-data-mcp

## 개요

한 줄: 한국 정부 공공데이터 5종(중기부·정부24·기업마당·나라장터·중소벤처24)을 Claude에서 바로 조회하는 MCP 서버.
현재 단계: 배포 (v0.1.2, npm `@leokim90/gov-data-mcp`, Cowork 세션에 연결 운영 중)

## 스택

- Node.js 20+ / 의존성은 `@modelcontextprotocol/sdk` + `express`(HTTP 진입점용) 2개 (의도적 최소화 — 추가 금지 항목 참조)
- 진입점 2종: stdio(`mcp-server.js`, 로컬/npm 사용자용) + Streamable HTTP(`http-server.js`, 원격 배포용). stdout은 MCP 프로토콜 전용 → 로그는 stderr만 (HTTP 모드도 동일)

## 구조

```
src/tools.js        # 도구 6종 정의 + callTool 디스패처(캐시·stderr 로그) — 두 진입점이 공유
src/mcp-server.js   # stdio 진입점 (로컬/npm)
src/http-server.js  # HTTP 진입점 (Streamable HTTP, AUTH_TOKEN+AUTH_TOKENS 다중 토큰, /healthz 라벨별 사용량)
src/env.js          # .env 폴백 로더 (기존 env 우선, dotenv 미사용)
src/core/*.js       # API별 fetch 모듈 (mss-biz / gov24 / bizinfo / nara-bid / smes)
src/core/utils.js   # 정규식 기반 XML/HTML 파싱 + 10초 타임아웃 fetch + 쿼터 검사 훅
src/core/cache.js   # 인메모리 TTL 캐시 (공용 키 쿼터 보호)
src/core/usage.js   # 일일 사용량 카운터 — 라벨×소스 원장, 전역 한도(datago 8000/bizinfo·smes 1000) + 라벨별 하드 캡(LABEL_QUOTAS) 동시 적용, KST 리셋
src/core/client-context.js  # AsyncLocalStorage — HTTP 요청의 클라이언트 라벨을 인자·캐시 키 오염 없이 fetchWithTimeout까지 전파
tests/              # parsing.test.js(유닛 42) + cache-usage.test.js(유닛 20, 라벨별 쿼터 포함) + smoke.js + mcp-handshake.js + http-handshake.js(5페이즈)
tests/fixtures/     # 실 API 응답 픽스처(정상/깨진스키마/에러) — fetch 모킹용
```

## 도구 6종

fetch_mss_biz(중기부 공고) / fetch_gov24_services(검색) / fetch_gov24_service_detail(상세) / fetch_bizinfo_programs(기업마당) / fetch_nara_bids(나라장터 입찰) / fetch_smes_notices(중소벤처24, 마감일 자동 필터)

## API 키 (.env, 3종)

- `DATA_GO_KR_SERVICE_KEY` — data.go.kr (중기부/정부24/나라장터 공통)
- `BIZINFO_API_KEY` / `SMES_API_KEY` — 선택
- HTTP 모드 인증: `AUTH_TOKEN`(관리자, 'default' 라벨) + `AUTH_TOKENS`(부서별, `라벨:토큰` 콤마 구분, 2026-07-28 추가) 병행. 라벨별 요청 수는 `/healthz`의 `clients`로 노출 (KST 리셋). 형식 오류·라벨 중복은 기동 거부
- `LABEL_QUOTAS`(선택, `라벨:비율%` 콤마 구분, 2026-07-29 추가) — 라벨별 일일 하드 캡. 전역 한도(datago 8000/bizinfo·smes 1000) 대비 백분율이며 두 한도가 동시에 성립(전역 우선 검사). 미신뢰 트래픽(PlayMCP 등 공개 마켓플레이스)이 회사 내부 라벨의 쿼터를 잠식하지 못하게 한다. 캡 미설정 라벨은 전역 한도까지 무제한. 라벨은 AUTH_TOKEN/AUTH_TOKENS 등록 라벨이어야 함(오타는 기동 거부). `/healthz`의 `labels`에 라벨별 실제 소비량+캡 노출
- `CACHE_WARM_TOOLS`(선택, 콤마 구분 도구명, 2026-07-29 추가) — 기동 직후 + 50분 주기로 지정 도구를 기본 인자로 백그라운드 호출해 캐시를 미리 채운다. mss_biz 등 느린 상류 API(3~8초)의 콜드 미스를 실사용자가 만나지 않게 하기 위함. 필수 인자가 있는 도구(gov24_services, gov24_service_detail)는 대상에 넣지 말 것
- 키 미설정 시 에러 대신 `{ items: [], warning: '키_미설정' }` 반환 — **이 graceful 폴백 계약을 깨지 말 것** (ai_match 등 소비처가 빈 배열 폴백에 의존)

## 명령어

dev/start: `npm start` (stdio) · `npm run start:http` (HTTP, AUTH_TOKEN 필수) · test: `npm test` (유닛 59 + smoke 6 + stdio/HTTP 핸드셰이크, 키 없어도 통과해야 정상)
클라이언트 등록(npm): `claude mcp add gov-data --env DATA_GO_KR_SERVICE_KEY=... -- npx -y @leokim90/gov-data-mcp`
클라이언트 등록(로컬소스, 미배포 수정 즉시 반영): `claude mcp add gov-data --scope user --env DATA_GO_KR_SERVICE_KEY=... -- node <repo>/src/mcp-server.js`

## 하면 안 되는 것

- 의존성 추가 금지 (XML 파서 라이브러리 포함) — 경량 원칙. 허용된 예외는 SDK + express(HTTP 진입점, 2026-07-22 원격 배포 스펙) 2개뿐. 파싱 문제는 utils.js 정규식 보강으로 해결
- HTTP 서버를 토큰(AUTH_TOKEN/AUTH_TOKENS) 없이 기동 가능하게 변경 금지 — 공용 키 무인증 공개 방지 (기동 거부가 의도된 동작)
- 기존 AUTH_TOKEN('default' 라벨) 하위호환 제거 금지 — 이미 배포된 토큰·커넥터 등록이 이에 의존
- 키 미설정 시 throw로 변경 금지 — graceful 빈 배열 계약 유지
- stdout에 console.log 금지 — MCP 프로토콜 깨짐 (stderr만)
- 결과 텍스트 500자 제한 해제 금지 — 컨텍스트 비용 방어
- nara 오퍼레이션을 `...PPSSrch`에서 기본형(`getBidPblancListInfo{type}`)으로 되돌리기 금지 — 기본형은 `bidNtceNm`을 조용히 무시해 키워드 검색이 전혀 안 된다 (2026-07-28 실 API 검증, 아래 리스크 항목 참조)
- 클라이언트 라벨을 도구 `args`에 실어 전달 금지 — `tools.js`의 캐시 키(`stableStringify(args)`)가 라벨별로 쪼개져 캐시 히트가 사라지고 상류 API 호출이 오히려 늘어난다 (라벨은 `core/client-context.js`의 AsyncLocalStorage로만 전파)
- HTTP 서버를 스테이트리스(요청마다 새 Server+Transport, `sessionIdGenerator: undefined`)에서 세션 재사용 모드로 전환 금지 — 라벨 귀속이 요청 컨텍스트 생성 시점에 고정되므로, 세션을 재사용하면 이후 요청까지 최초 요청의 라벨로 잘못 집계된다

## 알려진 리스크 (2026-06-10 점검)

- 정부 API 스키마 변경 시 파싱이 **조용히 빈 배열로 실패**한다 — totalCount가 갑자기 0이면 스키마 변경 의심
- smes 마감일 필터: 날짜 파싱 실패(빈 값/`Invalid Date`) 항목은 필터 통과 (API 형식 신뢰) — 2026-06-10 `Invalid Date`도 통과하도록 수정
- nara: API가 `inqryDiv`+조회기간을 필수로 요구 → 미지정 시 기본 최근 30일 자동 설정. 에러 헤더(resultCode≠00)는 warning으로 표면화(조용한 실패 방지)
- nara 키워드 검색 (2026-07-28 수정, v0.1.7): 기본 오퍼레이션은 `bidNtceNm`을 **에러 없이 무시**한다 — '제주'/'청소'/키워드없음 모두 totalCount 13627로 동일했다. 조달청 검색 오퍼레이션 `getBidPblancListInfo{type}PPSSrch`만 검색이 먹는다. 키워드 없이 호출하면 총건수·응답 필드(113개)가 기본형과 동일해 커버리지 손실 없음. **다른 파라미터(`ntceInsttNm` 등)도 기본형에서는 무시되므로, 필터 추가 시 반드시 실 API로 "값을 바꿨을 때 totalCount가 변하는지" 먼저 확인할 것**
- 유닛 테스트: `tests/parsing.test.js`(node:test, 픽스처 기반 45종). 파싱 로직 수정 시 `tests/fixtures/`에 실API 응답 픽스처 추가 후 테스트 먼저 작성
- **mss_biz(중기부 사업공고) API가 느리다** (2026-07-29 실측): 캐시 미스 기준 3.1~8.6초, PlayMCP p99 3,000ms 요건을 초과한다. 우리 코드 문제가 아니라 data.go.kr 백엔드 처리 지연으로 보임. `CACHE_WARM_TOOLS`로 완화(위 API 키 섹션 참조) — 워밍 후 실사용 요청은 캐시 히트로 21ms 확인. nara도 1회 4.3초 관측되어 잠재 위험, 함께 워밍 대상에 포함 권장
- **SMES_API_KEY가 계정 쪽에서 거부됨** (2026-07-29 발견, 미해결): smes.go.kr이 `인증키 오류. 허용되지 않은 인증키입니다`(HTTP 200, resultCd=9)로 명시적 거부. portal.smes.go.kr API 안내 페이지에서 공식 스펙 확인 결과 엔드포인트(`extPblancInfo`)·파라미터명(`token`)은 우리 코드와 정확히 일치 — **코드 문제 아님**. 새로 발급받은 키(포털에 "사용 중 Y" 표시)로 교체해도 동일 오류 재현 — API 안내 문구에 "신청 및 가능여부를 판단하여 제공"이라고 돼 있어 포털의 Y 표시와 별개로 운영팀 반영에 지연이 있을 수 있음. 안 되면 중소벤처24 운영팀((044) 300-0990, smeshelp@tipa.or.kr)에 "gov-mcp" 시스템명으로 신청한 공고정보 API 키 활성화 여부 문의
- **smes.go.kr 토큰 인코딩 주의**: 공식 가이드가 "GET 호출시 url encoding 필요"라고 안내하지만, 우리 코드는 `url.searchParams.set('token', key)`를 써서 **자동으로 인코딩**한다 — 그래서 `.env`에는 반드시 **원본(미인코딩) 키**를 저장해야 한다. 과거 `%2F` 등이 이미 포함된 사전 인코딩 키를 `.env`에 넣었다가 이중 인코딩(`%2F`→`%252F`)으로 깨진 이력 있음(2026-07-29 발견)

## 배포

npm publish (버전 bump → `npm publish --access public`) · 헬스체크: `npm test` + 실도구 1회 호출(fetch_mss_biz numOfRows=3)

## 고도화 백로그

1. **원격 배포 전환**: `~/workspace/mcp-remote-deploy-spec.md` 스펙 참조. **완료 (2026-07-22)**
   - ✅ 코드 구현: tools.js 추출 + http-server.js(Streamable HTTP, 토큰 인증 2방식) + 캐시/사용량 카운터 + Dockerfile + 테스트 2종. sangkwon-mcp 패턴 동일 적용
   - ✅ Cloudtype 배포: `https://port-0-gov-data-mcp-mrvnrogm068d6cba.sel3.cloudtype.app` (서울 리전 gke-seoul-3, node@22 프리셋, 프리티어 0.5GB). **프리티어는 프로젝트 1개 제한이라 sangkwon-mcp 프로젝트 안에 서비스로 공존** (서비스 4개까지 가능)
   - ✅ 검증: healthz / 잘못된 토큰 401 / initialize / data.go.kr 실호출 성공(국내 IP라 차단 없음) / 2회차 캐시히트(usage 1 고정 + cacheEntries 1)
   - 재배포: `ctype apply -f <yaml>` (스테이지 `@thepoi112/sangkwon-mcp:main`). AUTH_TOKEN·키는 Cloudtype 콘솔 서비스 설정에서 조회
   - ✅ 부서 배포 (2026-07-28): AUTH_TOKENS 다중 토큰(라벨별 발급/회수/사용량) + 온보딩 안내문 `docs/team-onboarding.md`. Cloudtype 반영·재배포 완료(`ctype apply`로 기존 env 보존한 채 AUTH_TOKENS만 추가), sales/planning 2개 라벨 발급
   - ✅ 회사 조직 커넥터 등록 (2026-07-28): ONE finger 워크스페이스에 커스텀 커넥터로 연결 완료, 도구 6종 노출 확인. 팀원은 각자 "사용자 지정 → 커넥터 → 연결" 클릭만 하면 됨. OAuth 불필요(경로 토큰 방식)
   - ⬜ 남은 것: npm 배포본이 0.1.5로 뒤처짐 → `npm publish`로 0.1.7 반영 필요 (npx 사용자는 nara 키워드 버그가 남아있음). 이 맥은 대화형 `npm login` 불가 → 토큰 방식 사용
   - 주의: 프리티어 리소스는 매일 1회 중지·재시작 → 인메모리 캐시/사용량 카운터 리셋 (허용된 트레이드오프)
2. **카카오 PlayMCP 공개 마켓플레이스 등록** (2026-07-29 착수)
   - ✅ 도구 6종에 `annotations`(readOnlyHint 등 5개 필드) + 영문·국문 병기 description 반영 — 개발가이드 심사 반려 사유 2건 해소
   - ✅ 라벨별 쿼터 분리(`LABEL_QUOTAS`, 위 API 키 섹션 참조) — PlayMCP 공개 트래픽이 회사(ONE finger) 커넥터의 data.go.kr 쿼터를 잠식하지 못하게 소프트웨어로 격리. Cloudtype 배포에는 아직 `LABEL_QUOTAS` 미설정(무동작 상태) — 등록 직전 `playmcp` 라벨 토큰 발급 + `LABEL_QUOTAS=playmcp:25%` 추가 필요
   - ✅ MCP Inspector v2 CLI(`--cli --method ...`) 점검 완료: initialize/tools-list(annotations 포함)/tools-call 전부 정상
   - ✅ 프로토콜 버전 범위(2025-03-26~2025-11-25) 협상 확인 완료 — SDK가 요청 버전을 정확히 echo, 범위 밖은 최신(2025-11-25)으로 안전 폴백
   - ✅ p99 응답속도 실측 + 완화: mss_biz 3.1~8.6초로 3,000ms 초과 확인 → `CACHE_WARM_TOOLS` 백그라운드 워밍 도입, 워밍 후 21ms(캐시 히트) 확인 (위 알려진 리스크 참조)
   - ⬜ 남은 것: Cloudtype 배포 시 `LABEL_QUOTAS=playmcp:25%`(playmcp 토큰 발급 포함) + `CACHE_WARM_TOOLS=fetch_mss_biz,fetch_nara_bids` 적용, SMES_API_KEY 재발급, npm 0.1.7 배포 반영 후 최종 등록 제출
