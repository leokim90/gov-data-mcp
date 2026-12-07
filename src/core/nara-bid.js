// --- 나라장터 입찰공고정보서비스 ---
// endpoint: apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfo{type}PPSSrch
// type: Servc(용역) | Cnstwk(공사) | Thng(물품) | Frgcpt(외자)
//
// 오퍼레이션이 PPSSrch 계열인 이유 (2026-07-28 실 API 검증):
// 기본 오퍼레이션(getBidPblancListInfo{type})은 bidNtceNm을 조용히 무시한다.
// '제주'/'청소'/키워드없음 모두 totalCount 13627로 동일 → 검색이 전혀 안 됨.
// 검색이 실제로 먹는 것은 조달청 검색 오퍼레이션(...PPSSrch)뿐이고,
// 키워드 없이 호출하면 총건수·응답 필드(113개)가 기본 오퍼레이션과 동일해
// 커버리지 손실 없이 통째로 대체할 수 있다.
import { formatDate, fetchWithTimeout } from './utils.js';

// Date 객체를 나라장터 조회 파라미터 형식(YYYYMMDDHHMM)으로 변환
function toInqryDt(date) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}` +
    `${p(date.getHours())}${p(date.getMinutes())}`
  );
}

// YYYYMMDDHHMM 문자열을 days일 옮긴다 (한쪽 날짜만 받았을 때 반대쪽을 채우는 용도)
function shiftInqryDt(dt, days) {
  const [y, m, d, h, min] = [dt.slice(0, 4), dt.slice(4, 6), dt.slice(6, 8), dt.slice(8, 10), dt.slice(10, 12)].map(Number);
  return toInqryDt(new Date(y, m - 1, d + days, h, min));
}

// 조회 기간 상한: 2026-11-10부터 양 끝 날짜를 포함해 7일. 정확히 7일 전부터 조회해도 [07] 에러(2026-12-07 실 API 검증)
const MAX_SPAN_DAYS = 6;

// 나라장터 입찰공고 조회 (기본: 용역)
export async function fetchNaraBidList({
  numOfRows = 20,
  pageNo = 1,
  type = 'Servc',
  keyword,
  inqryBgnDt,
  inqryEndDt,
} = {}) {
  const key = process.env.DATA_GO_KR_SERVICE_KEY;
  if (!key) {
    return { items: [], totalCount: 0, warning: 'DATA_GO_KR_SERVICE_KEY 미설정' };
  }

  const endpoint = `https://apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfo${type}PPSSrch`;
  const url = new URL(endpoint);
  url.searchParams.set('serviceKey', key);
  url.searchParams.set('numOfRows', String(numOfRows));
  url.searchParams.set('pageNo', String(pageNo));
  url.searchParams.set('type', 'json');

  // 나라장터 API 필수 파라미터: inqryDiv(조회구분=공고게시일시) + 조회기간
  // 미설정 시 "필수값 입력 에러"로 조용히 빈 배열이 반환되므로 기본값을 채운다
  url.searchParams.set('inqryDiv', '1');

  // 조회기간 기본값: 오늘 포함 최근 7일. 한쪽만 주면 그 날짜 기준 7일 (둘 다 주면 그대로 사용)
  if (!inqryEndDt) {
    inqryEndDt = inqryBgnDt ? shiftInqryDt(inqryBgnDt, MAX_SPAN_DAYS) : toInqryDt(new Date());
  }
  inqryBgnDt = inqryBgnDt || shiftInqryDt(inqryEndDt, -MAX_SPAN_DAYS);
  url.searchParams.set('inqryBgnDt', inqryBgnDt);
  url.searchParams.set('inqryEndDt', inqryEndDt);

  // 공고명 키워드 검색
  if (keyword) url.searchParams.set('bidNtceNm', keyword);

  try {
    const res = await fetchWithTimeout(url.toString());
    if (!res.ok) {
      return { items: [], totalCount: 0, error: `나라장터 API HTTP ${res.status}` };
    }
    const json = await res.json();

    // 에러 응답 감지: 정상은 resultCode '00'. 그 외(필수값 누락 등)는
    // 조용히 빈 배열로 삼키지 않고 warning으로 표면화한다 (graceful 계약)
    const header =
      json?.response?.header || json?.['nkoneps.com.response.ResponseError']?.header;
    if (header && header.resultCode && header.resultCode !== '00') {
      return {
        items: [],
        totalCount: 0,
        warning: `나라장터 API 응답 코드 [${header.resultCode}] ${header.resultMsg || ''}`.trim(),
      };
    }

    const totalCount = parseInt(json?.response?.body?.totalCount || '0', 10);
    const rawItems = json?.response?.body?.items || [];
    if (!Array.isArray(rawItems)) return { items: [], totalCount: 0 };

    const items = rawItems.map((item) => ({
      bidNtceNo: item.bidNtceNo || '',
      bidNtceNm: item.bidNtceNm || '',
      ntceInsttNm: item.ntceInsttNm || '',
      dminsttNm: item.dminsttNm || '',
      bidNtceDt: formatDate(item.bidNtceDt || ''),
      bidClseDt: formatDate(item.bidClseDt || ''),
      presmptPrce: item.presmptPrce || '',
      bidNtceDtlUrl: item.bidNtceDtlUrl || '',
      ntceKindNm: item.ntceKindNm || '',
      cntrctMthdNm: item.cntrctMthdNm || '',
      bidQlfctRgstDt: formatDate(item.bidQlfctRgstDt || ''),
      rbidPermsnYn: item.rbidPermsnYn || '',
    }));
    return { items, totalCount, pageNo, numOfRows };
  } catch (err) {
    return { items: [], totalCount: 0, error: `나라장터 입찰공고 API 실패: ${err.message}` };
  }
}
