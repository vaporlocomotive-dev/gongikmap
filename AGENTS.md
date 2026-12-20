# AGENTS.md — 공익맵 v2 개발·운영 가이드

> 이 문서는 프로젝트에 새로 참여하는 기여자와 AI 에이전트가 아키텍처, 도메인 규칙, 보안 불변 원칙, 검증 방법을 즉시 파악할 수 있도록 정리한 컨텍스트 가이드입니다. 사용자·API 레퍼런스는 [README.md](README.md), 기획 배경과 도메인 설계 근거는 [docs/PLANNING_IDEAS.md](docs/PLANNING_IDEAS.md)를 참고하세요.

---

## 1. 프로젝트 개요 및 기본 원칙

- **프로젝트 요약**: 사회복무요원 복무기관의 **2027년 공석(TO)**, **실측 통근 시간(자동차·대중교통)**, **2021~2026 역대 소집일·스택별 경쟁률**, **다중 시·군·구 N분 통근권**, **근거 기반 1·2지망 포트폴리오**를 비교하는 단일 바이너리 로컬 루프백 웹 앱(`공익맵 v2`, `Cargo.toml` 버전 `0.2.0`).
- **기본 접속 주소**: `http://127.0.0.1:8770` (`PORT` 환경변수로 변경 가능).
- **선택 보안 환경변수**:
  - `REQUIRE_SAME_ORIGIN=1`: `/api/*` 요청에서 `Sec-Fetch-Site: same-origin` 또는 일치하는 `Origin`/`Referer` 헤더가 없으면 `403`으로 거부합니다.
- **Kakao 키 설정**: 환경변수 `KAKAO_REST_KEY`를 우선 확인하고, 없으면 `~/.config/gongikmap/secrets.env`(일반 파일, `64 KiB` 이하, 소유자 일치 및 `0600` 필수; 심볼릭 링크·권한 과다 파일은 경고 후 거부)에서 읽습니다. 키가 없으면 제3자 폴백 프록시를 호출하지 않고 fail-closed(`503` / `kakao_key_missing` / `transit_key_missing`)로 동작합니다. **키 파일의 실제 내용을 읽거나 로그·문서·응답에 절대 노출하지 마세요.**
- **의존성 원칙**: `Cargo.toml` 외부 크레이트는 `serde`, `serde_json`, `tokio`, `hyper`, `hyper-util`, `http-body-util`, `ureq`(`default-features = false`, `features = ["rustls", "gzip"]`), Unix 전용 `libc`로 고정합니다. 취약한 `tiny_http 0.12`나 npm 런타임 의존성을 추가하지 마세요.

---

## 2. 외부 데이터 소스 제약 및 붙여넣기 모드 원칙

1. **병무민원포털(`mwpt.mma.go.kr`) 실시간 접수현황은 본인인증 필수**:
   - 실시간 접수현황 조회 화면(`SHBMBISTJeopSuHHAN_M`)은 비로그인 요청 시 로그인 화면(`moveRoGeuIn_M.do`)으로 리다이렉트됩니다.
   - 개인 본인인증 세션 없이는 백엔드에서 자동 스크래핑할 수 없으며, **인증·접근제어·캡차 우회 시도는 절대 금지**됩니다.
2. **공공데이터포털(`data.go.kr`) 공식 Open API 한계**:
   - 병무청 공식 오픈 API는 기관·소집일·공석 배정인원 위주로 제공하며 실시간 지원자 수나 스택 분포는 제공하지 않습니다.
3. **공익모아(`apiv2.gongikmoa.com`) 조회 범위**:
   - `/gov/next-mob?sigunguCode={code}`: 차기 본인선택 공석(TO) 데이터 제공 → Tab 1(`2027 티오 · 통근 조회`), Tab 3(`통합 통근권 N분`), Tab 4(`1·2지망 포트폴리오`)에서 사용.
   - `/gov/mob/plans?year={year}&round={round}&sigunguCode={code}`: 회차별 경쟁률 데이터 제공 → Tab 2(`복무지 경쟁률 · 스택 분석`) 및 Tab 4 근거 계산에서 사용(접수 진행 중인 회차는 원천 서버에 최종 집계가 적재되기 전까지 빈 배열 `[]`이 반환될 수 있음).
4. **브라우저 로컬 붙여넣기 모드(`#comp-paste-box`)**:
   - Tab 2 상단의 접이식 패널에서 사용자가 병무민원포털 등에서 직접 복사한 TSV·CSV·HTML 표를 클라이언트 순수 문자열 파서(`parsePastedCompetition`, 최대 `512 KiB`, CSV·TSV·HTML 표 모두 최대 `5000`행 × `64`열)로 분석하고 공개 카탈로그(`/api/institution-catalog`)와 매칭해 보강합니다.
   - **유지 제약**: 인증 우회·외부 크롤링 금지, 붙여넣기 원문·입력 주소의 `localStorage`/공유 URL 저장 및 불필요한 외부 전송 금지, `innerHTML`/`DOMParser` 미사용(`createElement` + `textContent`), strict CSP(`script-src 'self'`, `style-src 'self'`) 준수.

---

## 3. 도메인 · UX · 보안 · 프라이버시 불변 규칙

### 3.1 도메인 · UX 불변 규칙
1. **좌표값 UI 비노출**: 위경도(`x`, `y`) 숫자를 화면 표·카드·툴팁·모달·카탈로그 응답에 절대 렌더링/노출하지 마세요(백엔드 거리 계산·경로 호출·SVG 투영 계산 전용).
2. **광역 구분 → 시·군·구 2단 선택 및 공통 필터 동기화**: `#region-select` → `#sigungu-select` 계층과 8종 프로필 제한 필터(`mental, spine, criminal, asthma, atopy, seizure, tattoo, no_welfare`)를 모든 탭에서 일관되게 공유하세요.
3. **개인 합격확률·당락선 추정 금지**: 기관마다 전공·직업선호도·미선발 횟수 등 우선순위가 다르므로 개인 합격률(`%`)이나 임의 커트라인을 추정하지 마세요. 관측 연도, 같은 스택(`same`)·상위 스택(`higher`) 실제 1지망 인원, 과거 1지망 미달 이력, `근거 부족` 사유만 사실대로 표시합니다.
4. **원천 데이터 해석 정확성**:
   - `first3` 라벨은 API 정의가 확정되지 않았으므로 **`원천 분류 3`** 표기를 유지하세요 ([src/competition.rs](src/competition.rs), [web/index.html](web/index.html)).
   - `jeonGongApplicants`는 지망·스택 교차 내역이 없으므로 지원자 합계에 더하지 말고 **`전공 N명 (합계 별도)`** 로 분리 표시하세요.
   - `*근무지` 주석이 붙은 기관(`강남서초교육지원청`, `서울교통공사` 등)은 `isHqAddress: true` + `workplaceNote`로 안내하고, 확정 근무지 통근 순위(`withinCutoffItems`)에서 분리(`hqItems`)하세요.
   - 도로명 좌표가 없는 주석 단독 기관(`서울특별시교육청` 등)은 탈락시키지 말고 `unlocatedItems`에 공석·소집일을 보존하세요.
   - `only2027=false`에서 `/gov/next-mob` 호출이 실패하면 `quota2027Known: false`를 반환해 실제 `0명`과 `조회 불가`를 구별하세요.
   - `sexualOffenseRestrictedYn == "N"`인 `사회복지시설`은 `criminal` 필터에서 제외되므로, 제한 목록에도 `"수형·범죄경력 제한"`을 일관되게 표시하세요.
   - 경로 도형(`pathPoints`)이 비어 있는 구간에는 임의 직선을 긋지 않고 핀만 표시하세요 ([web/zone_map.js](web/zone_map.js)).

### 3.2 보안 · 프라이버시 불변 규칙
1. **루프백 바인딩 고정**: `127.0.0.1`(`Ipv4Addr::LOCALHOST`)에만 바인딩하세요 ([src/main.rs](src/main.rs)).
2. **요청 검증 및 자원 보호**:
   - `validate_host` ([src/main.rs](src/main.rs)): 단일 `Host` 헤더가 `127.0.0.1:{port}` 또는 `localhost:{port}`(포트 `80`일 때만 포트 생략 허용)가 아니면 `403`.
   - `handle_request_with_policy` ([src/main.rs](src/main.rs)) / `dispatch` ([src/transport.rs](src/transport.rs)): origin-form이 아닌 요청 대상(`!raw_url.starts_with('/')`) 및 URI authority 포함 대상은 `403`으로 거부하고, `/api/*`뿐 아니라 단일 `/api` 경로도 동일하게 API 정책(출처 검증·동시성 제한)으로 보호합니다.
   - `validate_api_origin` / `validate_api_origin_policy` ([src/main.rs](src/main.rs)): `/api` 및 `/api/*`에서 단일 `Sec-Fetch-Site`(`same-origin`·`none`만 허용, 중복 시 `403`), 단일 `Origin`·`Referer`가 `http://{validated_host}`(포트 `:80`일 때는 포트 생략 출처 포함)와 일치해야 하며 불일치 시 `403`. `REQUIRE_SAME_ORIGIN=1` 설정 시에는 `Sec-Fetch-Site: same-origin` 또는 일치하는 `Origin`/`Referer` 중 하나가 없으면 `403`을 반환합니다.
   - 요청 경로+쿼리 `> 4096`바이트는 `414`, URL 쿼리 내 민감 키(`address`/`instAddress`/`filters`/`myStack`, 대소문자 무시)는 모든 메서드에서 `400`, POST 전용 경로(`/api/search`, `/api/commute-zone`, `/api/route-detail`)의 `GET`은 `Allow` 헤더를 포함한 `405`, `POST` 단일 `Content-Type: application/json`(선택적 `charset=utf-8`) 미충족은 `415`(중복 헤더는 `400`), `Content-Length` 또는 본문 `> 32 KiB`(`32768`바이트)는 `413`, `address`/`instAddress` UTF-8 `> 256`바이트 또는 제어 문자는 `400`, 허용 외 메서드는 `Allow` 헤더를 포함한 `405`.
   - `hyper 1` + `tokio` 트랜스포트([src/transport.rs](src/transport.rs))는 `Transfer-Encoding`·중복 `Content-Length`를 `400`으로 거부하고, 헤더·본문 읽기 타임아웃 `10s`(`408`), 응답 쓰기 전체 마감 `10s`(`WriteTimeoutStream`), 동시 연결 최대 `64`개, `/api/*` 동시 처리 최대 `4`개(`503`), `spawn_blocking` 패닉 격리(`500` JSON + 보안 헤더)를 강제합니다.
3. **응답 헤더 · CSP · XSS 방어**:
   - HTML `Content-Security-Policy` ([src/main.rs](src/main.rs)): `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`. CSS·JS·파비콘·API JSON 응답에는 `default-src 'none'; frame-ancestors 'none'`을 적용합니다. **인라인 `<script>`, 인라인 `style=""`, `onclick=""` 속성 금지.**
   - 모든 응답에 `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`을 적용합니다.
   - 정적 HTML·JS·CSS·`/favicon.ico` 응답에는 `Cache-Control: no-cache`, 모든 JSON 응답에는 `Cache-Control: no-store` 적용.
   - API 유래 문자열을 `innerHTML`에 넣지 마세요(`createElement`/`createElementNS` + `textContent`만 사용, `tel:` 링크 허용 문자·길이 필터링 및 외부 `href`의 `http:`/`https:` 검증 유지).
4. **민감정보 격리 및 외부 통신 제한**:
   - 브라우저 → 백엔드 조회 시 `address`, `filters`, `myStack`은 `POST` 본문으로 전송하고, 서버 로그에 요청 URL·본문·패닉 상세를 남기지 마세요.
   - `route_detail` ([src/route_detail.rs](src/route_detail.rs))은 서버가 기관 코드로 조회한 공개 기관 주소만 공유 지오코딩 캐시(`cached_geocode`)에 넣고, 클라이언트가 제출한 `instAddress`는 `geocode_unpersisted`로 요청 단위로 격리 처리합니다.
   - `localStorage` 키 `gongikmap.bookmarks.v1`에는 `{institutionCode, sigunguCode, name, type}` 4개 공개 필드만 최대 20건 저장하세요.
   - 공유 링크 허용 키 16종(`tab, region, sigungu, sigungus, year, round, month, budae, field, mode, maxMin, compare, limit, only2027, startDate, seonBokMu`) 외의 `address`, `filters`, `myStack`, 붙여넣기 원문을 절대 URL에 포함하지 마세요.
   - CSV 내보내기(`csvCell`, `formatCsv`)는 `\uFEFF` BOM, RFC 4180 따옴표/줄바꿈 이스케이프, 수식 인젝션 중화(ASCII/유니코드 공백·BOM 뒤 `=`, `+`, `-`, `@` 및 선두 `\t`/`\r`에 `'` 접두)를 반드시 유지하세요.
   - `ureq::Agent` ([src/service.rs](src/service.rs)): `https_only(true)`, `proxy(None)`, `max_redirects(0)`, 연결 타임아웃 `5s`·전체 타임아웃 `10s`, 본문 상한 `10 MiB`, 5xx·네트워크 일시 오류만 `150ms` 후 1회 재시도(4xx 재시도 금지), `502` 응답은 `public_upstream_error`의 고정 한글 문구만 노출하세요.
   - `is_allowed_kakao_auth_url` ([src/service.rs](src/service.rs)): `Authorization: KakaoAK` 헤더는 공식 Kakao API 3개 경로(`https://dapi.kakao.com/v2/local/search/address.json`, `https://dapi.kakao.com/v2/routing/publictraffic`, `https://apis-navi.kakaomobility.com/v1/directions`)의 쿼리 문자열 접미사(`?`만 허용, 포트·사용자정보·`#`·제어문자 거부) 외 URL로 절대 전송하지 마세요.
   - `KakaoKey::load_with_warnings` ([src/service.rs](src/service.rs)): 절대 경로 `HOME`만 허용하고 ASCII 제어문자 및 `..`(`ParentDir`) 구성 요소를 거부하며, 공백 없는 출력 가능 ASCII(`1..=256`바이트) 검증, `secrets.env` `symlink_metadata`·`O_NOFOLLOW | O_NONBLOCK`·열린 FD `metadata`의 `dev`/`ino` 일치 검증·일반 파일 여부·`64 KiB` 상한·Unix 소유자 일치 및 `0o077` 거부를 유지하세요.
   - 인메모리 캐시 수명·상한: `geocode_memo` 정상 결과 `24h`/미일치 `5m`, `year_plans_memo` `6h`(최대 `2048`, 오래된 항목부터 퇴거), `route_memo` `15m`, `sigungus_memo`는 빈 목록 저장을 거부합니다.
   - `/api/portfolio` 응답([src/portfolio.rs](src/portfolio.rs))에는 출발지 원시 좌표(`origin.{x,y}`) 대신 `originAddress`만 포함합니다.
   - 붙여넣기 파서([web/competition.js](web/competition.js))는 UTF-8 `512 KiB` 상한, 행(`5000`)·열(`64`) 초과 거부 및 ReDoS 방지를 위한 `normalizeDateCell`(길이 `40` 초과 조기 종료, 비역추적 요일 접미사), `normalizeHeaderText`(`단위[^()]{0,32}`, 길이 `128` 상한), `matchHeaderColumn`(길이 `120` 초과 생략)을 유지하세요.

---

## 4. 코드베이스 구조 및 모듈 지도

| 파일 | 핵심 책임 및 주요 구성 요소 |
|---|---|
| [src/main.rs](src/main.rs) | `127.0.0.1` 루프백 서버, `validate_host`/`validate_api_origin_policy`(`REQUIRE_SAME_ORIGIN` 옵션), POST 전용 경로 `GET` 405 및 쿼리 PII `400` 거부, 엄격한 `application/json` POST·필드/배열 상한 파서, `include_bytes!` 정적 자산 서빙 및 전 응답 보안 헤더, 10개 API 라우팅, 서버 보안 테스트 |
| [src/transport.rs](src/transport.rs) | `hyper 1` + `tokio` HTTP/1.1 트랜스포트, `Transfer-Encoding`/중복 `Content-Length` 거부, 선언 `Content-Length`·본문 32 KiB `413`, 읽기 타임아웃 10초 `408`, 연결 64개·API 동시 4개 `503` 세마포어 및 `spawn_blocking` 패닉 격리 |
| [src/service.rs](src/service.rs) | `Backend`, `KakaoKey`(`load_with_warnings`, ASCII 문자·`secrets.env` `symlink_metadata`/`O_NOFOLLOW`/소유자/`0600` 거부), fail-closed Kakao 호출, `parallel_map`(최대 6배치), 인메모리 캐시(`sigungus_memo` / `geocode_memo` 만료 미스 우선 정리 / `route_memo` / `year_plans_memo`), `geocode_unpersisted`, `warm_car_routes`/`warm_transit_routes`, `/api/search`, `/api/institution-catalog`, `/api/service-fields`, `car_result_failed` |
| [src/competition.rs](src/competition.rs) | `/api/competition`, `/api/institution-history`, `StackCounts { higher, same }`, `seonBokMuYn`/`budae`/`jeonGongApplicants` 처리, `attach_distances` `code=0` 격리 및 본청 동기화 |
| [src/commute_zone.rs](src/commute_zone.rs) | `/api/commute-zone`, 다중 자치구(1~6개) 대표 시·군·구 재귀속 및 슬롯 중복 제거, 구별 균등 경로 예산(`ROUTE_BUDGET=36`, `HQ_ROUTE_BUDGET=10`, `SECONDARY_BUDGET=24`), `monthSummary2027` 및 `availableServiceFields` 반환 |
| [src/route_detail.rs](src/route_detail.rs) | `/api/route-detail`, 제출 주소와 공개 기관 주소 캐시 분리(`cached_geocode` 읽기 전용 재사용), 폴백 제어·비활성화 안내, `car_result_failed` 공용 사용, 대중교통/자동차 상세 구간 및 도형(`path_points`) |
| [src/portfolio.rs](src/portfolio.rs) | `/api/portfolio`(1~5개 지역, 다중 지역 멀티셋 병합·선택 공백 정규화, `extra_addrs` 보강 후 재정렬, 2024~2026 근거 분류 및 순위 보정), `/api/compare`(`sigungu:code` 최대 20곳) |
| [web/index.html](web/index.html) | 4개 탭(`commute`, `competition`, `zone`, `portfolio`), 붙여넣기 패널, 공통 검색 폼, 5종 지도 범례, 3개 `<dialog>`(`route-detail-dialog`, `compare-dialog`, `institution-history`) |
| [web/style.css](web/style.css) | 반응형 4탭 UI, 데스크톱 `.sub-detail` 줄바꿈, 붙여넣기 패널, 월별 공석 칩, SVG 지도·핀·경로·범례 스타일, `.history-heading` `z-index: 3`, 모달·모바일 카드 레이아웃 |
| [web/app.js](web/app.js) | `window.gongikCommute`(`getState`, `applyPublicState`, `refresh`, `onSelect`, `exportCsvData`, `getDirectory`, `getLastSearch`), 크로스탭 필터 재조회, 지역목록 실패 재시도 |
| [web/competition.js](web/competition.js) | `requestJson`, 붙여넣기 파서·`/api/institution-catalog` 카탈로그 보강, `institutionButton(..., titleName)`·이력 모달 재시도/포커스 복원·`tabIndex=0` 표 래퍼 |
| [web/zone_map.js](web/zone_map.js) | SVG 지도(핀 `r="14"` 히트영역)·경로 상세, `searchZone` 사전 검증 상태 초기화·오류 배너 재시도, 공유 URL 6곳 클램핑 안내 |
| [web/portfolio_compare.js](web/portfolio_compare.js) | 포트폴리오·비교함·북마크·CSV·공유 URL(`sharedTargets` >20/형식 구분, 5곳 클램핑 안내, 단일 지역 칩 비고정, `aria-expanded`) |
| [tests/portfolio_compare.test.cjs](tests/portfolio_compare.test.cjs) | Node 내장 `node:test` 기반 CSV 수식 중화·북마크 4필드 정제·공유 URL 민감키 배제·`sharedTargets` 구분 테스트 |
| [tests/api_response.test.cjs](tests/api_response.test.cjs) | API 응답 형식·HTTP 상태 안내, 리다이렉트·요청 취소, 민감 입력의 POST 본문 전송 테스트 |
| [tests/pasted_competition.test.cjs](tests/pasted_competition.test.cjs) | 병무민원포털 실시간 접수현황 TSV·CSV·HTML(2행 헤더·`td rowspan`·요일 날짜·반복 스택·합계 제외·XSS/서로게이트·512KB 비정상 HTML 선형 파싱) 테스트 |
| [tests/frontend_security.test.cjs](tests/frontend_security.test.cjs) | 정적 자산 위험 싱크 부재, `safeHttpUrl`/`kakaoMapSearchUrl`, `requestJson` 경로 검증, 북마크 프로토타입 오염·할당량 예외 방어 테스트 |
| [.github/workflows/ci.yml](.github/workflows/ci.yml) / [.github/dependabot.yml](.github/dependabot.yml) | GitHub Actions 6단계 CI 검증 워크플로 및 Cargo/GitHub Actions 주간 Dependabot 업데이트 설정 |
| [LICENSE](LICENSE) / [SECURITY.md](SECURITY.md) / [CONTRIBUTING.md](CONTRIBUTING.md) / [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | MIT 라이선스, 보안 취약점 비공개 제보 정책, 기여 가이드 및 커뮤니티 행동 강령 |

### 프론트엔드 스크립트 로드 순서 (고정)
[web/index.html](web/index.html)에서 다음 4개 스크립트가 순서대로 로드되며 전역 객체로 협력합니다. 로드 순서를 바꾸지 마세요.

1. [web/competition.js](web/competition.js) → `window.gongikApi.requestJson`, `window.gongikPaste` (`parsePastedCompetition`, `matchesBudaeFilter`), `window.gongikTabs` (`selectTabById`), `window.competition` (`calendarControls`, `institutionButton`, `getState`, `applyPublicState`, `exportCsvData`, `parsePastedCompetition` 등)
2. [web/zone_map.js](web/zone_map.js) → `window.gongikZoneMap` (`reasons`, `onSelect`, `openRouteDetail`, `recommendDistricts`, `getState`, `applyPublicState`, `exportCsvData`)
3. [web/portfolio_compare.js](web/portfolio_compare.js) → `window.gongikPortfolio` (`onSelect`, `bookmarkButton`, `sanitizeBookmarks`, `sharedTargets`, `buildShareUrl`, `copyShareUrl`, `restoreFromUrl`, `exportCsv`, `formatCsv`, `csvCell`)
4. [web/app.js](web/app.js) → `window.gongikCommute` (`getState`, `applyPublicState`, `refresh`, `onSelect`, `exportCsvData`, `getDirectory`, `getLastSearch`), `AbortController` + 요청 시퀀스 가드, `loadSigungus` 완료 후 `restoreFromUrl` 실행.

---

## 5. HTTP API 요약 레퍼런스 (10개 엔드포인트)

공개 조건은 `GET`으로 조회할 수 있으며, `address`·`instAddress`·`filters`·`myStack`(대소문자 무시)은 모든 메서드에서 URL 쿼리 파라미터로 거부(`400`)되고 `POST` JSON 본문에만 허용됩니다. 주소가 필수인 3개 경로(`/api/search`, `/api/commute-zone`, `/api/route-detail`)는 `POST` 전용입니다(`GET` 시 `405`).

| 경로 | 메서드 | 핵심 입력 및 반환 요약 |
|---|---|---|
| `/api/sigungus` | `GET` | 전국 광역 구분 목록(`regions`)과 시·군·구 목록(`items`, 서울→경기→인천→광역시 순) |
| `/api/search` | `POST` | 필수 `address, sigungu`; 선택 `limit`(10·20·30), `only2027`, `filters`, `month, startDate, budae, serviceField`. 거리·티오·일정, `unlocatedItems`, `quota2027Known` 반환 |
| `/api/competition` | `GET, POST` | 필수 `sigungu`; 선택 `year`(2021~2026), `round`(1·2), `month, budae, seonBokMu, serviceField`, POST 선택 `filters, address, myStack`. 소집일별 지망 경쟁률, `monthVacancy`, `myStackCounts` 반환 |
| `/api/institution-catalog` | `GET, POST` | 필수 `sigungu`; POST 선택 `address`. 해당 시·군·구 전체 공개 기관(유형·주소·본청 안내·제한·캐시 복무분야·선택 직선거리) 반환(`x`/`y` 및 경로 미포함) |
| `/api/institution-history` | `GET` | 필수 `code`. 기관의 역대 회차·소집일별 경쟁률(`records`)과 연도별 복무분야 정원(`yearPlans`) |
| `/api/service-fields` | `GET` | 필수 `codes`(쉼표 구분 기관 코드 1~80개). 기관별 복무분야 및 `allFields` 반환 |
| `/api/commute-zone` | `POST` | 필수 `address, sigungus`(1~6개); 선택 `mode`(transit·car), `maxMinutes`(15~120), `month, budae, serviceField, filters`. 실측 시간 순위 및 본청·미확인·위치미확정 목록 반환 |
| `/api/route-detail` | `POST` | 필수 `address` + (`sigungu, code` 또는 `instAddress`). 기관 핀, 교통수단별 구간·정류장·제공된 경로 도형(`pathPoints`) 반환 |
| `/api/portfolio` | `GET, POST` | 필수 `sigungu` 또는 `sigungus`(1~5개); 선택 `round, months, maxTransitMin`, POST 선택 `myStack, filters, address`. 출발지 원시 좌표 없이 `originAddress`와 2024~2026 근거 기반 후보 및 1·2지망 조합 |
| `/api/compare` | `GET, POST` | 필수 `targets`(`sigungu:code` 쉼표 구분 최대 20곳); POST 선택 `address`. 기관별 일정·제한·최근 회차·통근 비교표 |

---

## 6. 빌드 · 실행 · 검증 명령어 및 주의할 함정 (Pitfalls)

### 표준 검증 명령어

```sh
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
for script in web/*.js; do node --check "$script" || exit 1; done
node --test tests/*.test.cjs
cargo build --release --locked
```

### 로컬 실행 및 리버스 프록시 구성 시 유의사항

저장소 루트에서 릴리스 바이너리를 빌드한 뒤 루프백으로 실행합니다.

```sh
cargo build --release --locked
PORT=8770 ./target/release/gongikmap
```

- 강화된 보안 모드로 실행할 때는 필요에 따라 `REQUIRE_SAME_ORIGIN=1`을 함께 설정할 수 있습니다.
- 공익맵 프로세스는 항상 `127.0.0.1` 루프백에만 바인딩되므로, 원격 HTTPS 접속을 위해 앞단에 리버스 프록시를 두는 경우 TLS 종단과 함께 프록시에서 공개 `Origin`/`Sec-Fetch-Site` 검증, 요청 본문 크기 상한(`32 KiB`, 예: `LimitRequestBody 32768`), 읽기 타임아웃(`RequestReadTimeout` 등)을 설정하세요. 백엔드 전달 시에는 `Host`를 `127.0.0.1:{port}`로 고정(`ProxyPreserveHost Off`)하고 `Origin`/`Referer`를 `http://127.0.0.1:{port}`로 재작성하거나 제거해야 하며(`REQUIRE_SAME_ORIGIN=1` 사용 시 `Sec-Fetch-Site: same-origin` 유지), 외부 `https://` Origin을 그대로 전달하면 `403`이 반환됩니다.

### 주의할 함정 (Pitfalls)
1. **정적 자산 내장(`include_bytes!`)**: [src/main.rs](src/main.rs)는 바이너리에 내장된 `web/*` 바이트만 서빙합니다(런타임 디스크 읽기 없음). `web/*.html`, `web/*.css`, `web/*.js`를 수정한 뒤에는 **반드시 `cargo build --release`(또는 `cargo run --release`)로 재빌드하고 서버를 재기동**해야 반영됩니다.
2. **루프백 보안 헤더 검사**: `curl` 등으로 로컬 API를 스모크 테스트할 때 `Host`가 실제 바인딩 포트의 `127.0.0.1:{port}` 또는 `localhost:{port}`여야 합니다. `[::1]`이나 다른 `Origin`/`Referer`는 `403`을 반환합니다.
3. **스크립트 순서 및 Node 테스트 가드**: `web/index.html`의 4개 `<script>` 순서를 바꾸지 마세요. `web/competition.js`와 `web/portfolio_compare.js`의 `if (typeof document === "undefined") return;` 가드 전에는 DOM·`localStorage`에 접근하지 마세요.
4. **공유 URL `maxMin` ↔ API 파라미터명 차이**: 공유 URL과 탭 상태는 `maxMin`을 사용하지만, 백엔드 API는 Tab 3(`/api/commute-zone`)에서 `maxMinutes`, Tab 4(`/api/portfolio`)에서 `maxTransitMin`을 받습니다.
5. **Kakao 키 유무에 따른 외부 경로 분기**:
   - 키가 있으면 지오코딩(`dapi.kakao.com`), 대중교통(`dapi.kakao.com/v2/routing/publictraffic`), 자동차 요약·상세(`apis-navi.kakaomobility.com/v1/directions` — Kakao 앱에서 Directions 사용 설정 필요)를 호출합니다.
   - 키가 없으면 외부 프록시로 전송하지 않고 fail-closed로 동작합니다(지오코딩은 `503` / `KAKAO_KEY_MISSING_ERROR`, 자동차는 `kakao_key_missing`, 대중교통은 `transit_key_missing`).
6. **`cargo clippy` 플래그 위치**: `--quiet` 같은 Cargo 옵션은 `--` 뒤가 아니라 앞(`cargo clippy --quiet --all-targets -- -D warnings`)에 두어야 `rustc` 오류를 피할 수 있습니다.
