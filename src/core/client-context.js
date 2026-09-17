// --- 요청 단위 클라이언트 라벨 컨텍스트 ---
// 라벨은 http-server.js에서만 알 수 있는데, 실제로 쿼터를 쓰는 지점(fetchWithTimeout)까지
// 5홉 떨어져 있다. 인자로 넘기면 두 가지가 깨진다:
//  1) tools.js의 캐시 키(stableStringify(args))가 라벨별로 쪼개져 캐시 히트가 사라지고
//     상류 API 호출이 오히려 늘어난다 (목적이 정반대로 뒤집힘).
//  2) core 6종 함수는 src/index.js(npm main)가 재export하는 공개 라이브러리 API다 —
//     서버 내부 관심사인 라벨을 공개 시그니처에 새기면 되돌릴 수 없다.
// 그래서 라벨은 데이터가 아니라 "실행 환경"으로 취급해 AsyncLocalStorage로 앰비언트 전파한다.
import { AsyncLocalStorage } from 'node:async_hooks';

// 컨텍스트가 없는 경로(stdio 진입점, npm 라이브러리 사용자, 단위 테스트)의 귀속 라벨.
// stdio 사용자는 자기 API 키를 쓰므로 공용 키 쿼터 분리와 무관하지만, 카운터가 새면 안 된다.
// http-server.js에서 'default'와 함께 예약어로 막아 부서 라벨과 충돌하지 않게 한다.
export const NO_CLIENT_LABEL = 'local';

const storage = new AsyncLocalStorage();

// HTTP 요청 1건의 전체 처리(Server 생성 → transport 연결 → 도구 호출)를 이 컨텍스트 안에서 실행한다.
export function runWithClient(label, fn) {
  return storage.run({ label }, fn);
}

export function currentClientLabel() {
  return storage.getStore()?.label ?? NO_CLIENT_LABEL;
}
