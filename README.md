# 공익맵 v2

[![CI](https://github.com/vaporlocomotive-dev/gongikmap/actions/workflows/ci.yml/badge.svg)](https://github.com/vaporlocomotive-dev/gongikmap/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-Edition%202021-orange.svg)](Cargo.toml)

사회복무요원 복무기관의 2027년 공석, 통근 시간, 과거 모집 기록을 비교하는 로컬 웹 앱입니다. 네 탭에서 시·군·구와 관심 기관 비교함을 함께 사용합니다.

| 탭 | 조회 방법 |
|---|---|
| **2027 티오 · 통근 조회** | 집이나 가까운 역의 주소와 지역을 고릅니다. 직선거리 상위 10·20·30곳의 자동차·대중교통 시간, 월별 공석, 소집일, 훈련부대, 기관 연간 복무분야를 봅니다. 본청 거리에는 별도 배치 안내가 붙고 위치 미확정 기관도 공석 목록에 남습니다. |
| **복무지 경쟁률 · 스택 분석** | 주소 없이 접수년도·회차별 공석과 1·2지망 지원 인원을 봅니다. 내 스택을 선택하면 같은 스택과 상위 스택의 실제 1지망 지원자 수가 표시됩니다. 월·부대·선복무·분야 필터, 기관명 검색, 모집 이력을 제공합니다. 전공자 인원은 별도 집계입니다. 또한 병무민원포털 접수현황 표(TSV·CSV·HTML 테이블, 요일 포함 날짜·2행 헤더 지원)를 붙여넣으면 서버·외부 전송이나 저장 없이 브라우저에서 바로 분석할 수 있습니다. |
| **통합 통근권 N분** | 최대 6개 시·군·구(시·도 경계 인접 생활권 포함)를 추가하고 출발지·교통수단·시간을 선택합니다. 확인한 경로의 실제 소요시간으로 정렬하며 본청·경로 미확인·위치 미확정 기관은 따로 봅니다. 확인한 경로 수와 전체 후보 수가 함께 표시됩니다. 경로 상세는 원천에서 제공한 도형과 구간만 그립니다. |
| **1·2지망 포트폴리오** | 최대 5개 지역(인접·같은 권역 추천 포함)의 2027년 공석과 2024~2026년 같은 회차의 지원 현황을 비교합니다. 희망 월, 스택, 선택한 통근 조건에 따라 1·2지망 후보와 추천 조합을 보여줍니다. 각 후보에서 관측 연도·1지망 미달 이력·근거 부족 사유·자동차/대중교통 경로 사유를 확인할 수 있습니다. |

관심 기관의 **☆ 찜**을 누르면 모든 탭에서 같은 기관이 표시됩니다. 비교함에는 최대 20곳을 저장할 수 있으며 공석·소집일·이력·통근을 나란히 봅니다. **조회 조건 링크 복사**는 현재 탭의 공개 조건을, 비교함의 **비교 링크 복사**는 비교할 기관 코드까지 복원합니다. 공유된 비교표에서 기관을 직접 찜할 수 있습니다. **현재 탭 CSV 저장**은 현재 결과를, 비교함의 CSV 버튼은 열린 비교표를 내려받습니다. CSV는 한글용 UTF-8 BOM, 따옴표·줄바꿈 이스케이프, 수식처럼 보이는 문자열의 중립화를 적용합니다.

## 실행과 검증

사전 요구사항: Rust(stable, Edition 2021 지원), Node.js(내장 `node:test` 지원, 권장 20+).

```sh
cargo run --release --locked
```

기본 접속 주소는 `http://127.0.0.1:8770`입니다. 서버는 IPv4 루프백 `127.0.0.1`에만 바인딩합니다. 포트는 `PORT`로 바꿀 수 있습니다. `cargo build --release --locked`로 만든 `target/release/gongikmap`은 단독으로 실행할 수 있습니다. 서버는 바이너리에 내장된 HTML, JavaScript 4개와 CSS만 제공합니다. 웹 파일을 수정한 뒤에는 다시 빌드하세요. `/favicon.ico`는 204(`Cache-Control: no-cache`)를 반환합니다.

### 환경변수

| 이름 | 기본값 | 설명 |
|---|---|---|
| `PORT` | `8770` | 루프백(`127.0.0.1`) 수신 포트 (`0`~`65535`). |
| `KAKAO_REST_KEY` | 미설정 (선택) | Kakao REST API 키. 미설정 시 `~/.config/gongikmap/secrets.env`를 확인하며, 키가 없으면 외부 프록시로 폴백하지 않고 주소·경로 조회를 중단(fail-closed)합니다. |
| `REQUIRE_SAME_ORIGIN` | 비활성 (`0`/`false`) | `1` 또는 `true` 설정 시 `/api` 및 `/api/*` 요청에 `Sec-Fetch-Site: same-origin` 또는 일치하는 `Origin`/`Referer`를 필수로 요구합니다. |

```sh
cargo fmt --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
for script in web/*.js; do node --check "$script" || exit 1; done
node --test tests/*.test.cjs
cargo build --release --locked
```

## 데이터와 개인정보

- 브라우저는 주소·프로필 제외 조건·스택을 POST 본문에 보냅니다. 서버는 요청 URL이나 본문을 로그에 남기지 않으며 JSON 응답에는 `Cache-Control: no-store`를 적용합니다. 브라우저 저장소에는 찜한 기관의 코드, 시·군·구 코드, 기관명, 유형만 저장합니다. 공유 URL은 공개 조건만 허용합니다. 경쟁률 탭의 접수현황 표 붙여넣기 분석(최대 512 KiB, CSV·TSV·HTML 표 최대 5,000행 × 64열)은 브라우저 메모리에만 머물며 서버나 외부 API, 저장소, 공유 URL로 전송·저장되지 않습니다.
- 카카오 REST 키가 있으면 지오코딩·대중교통은 카카오 API로, 자동차 경로 요약과 상세는 Kakao Mobility Directions(`apis-navi.kakaomobility.com/v1/directions`)로 조회합니다. 해당 앱에서 Directions 사용을 설정해야 합니다. 키가 없으면 주소와 출·도착 좌표를 외부 프록시로 전송하지 않으며 지오코딩·자동차·대중교통 조회가 중단됩니다(주소가 필요 없는 지역·기관·모집 자료 조회는 공익모아에서 그대로 읽습니다).
- 키는 서버 환경변수 `KAKAO_REST_KEY` 또는 사용자 전용 파일 `~/.config/gongikmap/secrets.env`에서 읽습니다(공백 없는 출력 가능 ASCII 1~256바이트, 파일 64 KiB 이하). 파일에 저장한다면 권한을 `600`으로 설정하고 편집기에서 입력하세요(심볼릭 링크, 일반 파일이 아닌 경로, 64 KiB 초과 파일, 소유자 불일치 또는 그룹·타인 권한이 열린 파일은 경고 후 거부되며 키 값 자체는 로그에 남기지 않습니다). 셸 명령줄에 키를 직접 넣으면 명령 기록에 남을 수 있습니다.
- 개인 출발지 주소는 요청 단위로 처리합니다. 프로세스 메모리에서 지역 목록·공공기관 좌표(유효 24시간, 미일치 5분)·기관 연간 계획(유효 6시간)을 재사용하고, 좌표쌍별 경로 요약은 최대 15분간 재사용합니다. 서버 디스크 캐시는 없습니다. 사용자가 직접 저장한 CSV는 다운로드한 파일로 남습니다.
- **비공식 도구 안내 및 면책**: 이 프로젝트는 병무청(MMA), 공익모아, Kakao와 제휴하지 않은 독립적인 로컬 비교 도구입니다. `apiv2.gongikmoa.com` 등 외부 API는 예고 없이 변경·중단될 수 있으며, 실제 지원·소집 일정·우선순위 기준은 반드시 병무민원포털 공식 안내에서 확인하세요.

## 로컬 서버 보안

서버는 `Host`가 실제 수신 포트의 `127.0.0.1` 또는 `localhost`인지 확인합니다. API는 브라우저가 보낸 단일 `Origin`·`Referer`·`Sec-Fetch-Site` 헤더를 검증합니다(`Sec-Fetch-Site`는 `same-origin`과 `none`만 허용, 중복 헤더는 403). `REQUIRE_SAME_ORIGIN=1`을 설정하면 `/api` 및 `/api/*`에서 `Sec-Fetch-Site: same-origin` 또는 일치하는 `Origin`·`Referer` 중 하나를 필수로 요구해 헤더 없는 로컬 API 호출도 차단합니다. 이 검사를 통과하지 못한 요청은 403, 4096바이트를 넘는 요청 경로와 쿼리는 414, 허용되지 않은 메서드는 `Allow` 헤더가 포함된 405를 반환하며, `POST` `Content-Length`가 32 KiB를 넘거나 본문 크기가 초과하면 API 동시성 슬롯을 점유하기 전에 413을 반환합니다.

HTTPS 리버스 프록시(Apache 등)를 앞단에 둘 때는 프록시에서 공개 `Origin`·`Sec-Fetch-Site` 검증, `LimitRequestBody 32768`, `RequestReadTimeout`을 설정하고, 백엔드로 전달할 때 `Host`를 `127.0.0.1:{port}`로 설정(`ProxyPreserveHost Off`)하며 `Origin`/`Referer`를 `http://127.0.0.1:{port}` 기준으로 재작성하거나 제거하세요(`REQUIRE_SAME_ORIGIN=1` 사용 시 `Sec-Fetch-Site: same-origin` 유지). 그대로 `https://<외부도메인>` Origin을 전달하면 `403 Forbidden`이 반환됩니다.

HTML의 CSP는 스크립트·스타일·연결·폼을 같은 출처로 제한하고 객체, 기준 URL 변경, 프레임 삽입을 차단합니다. CSS·JS·API JSON·파비콘을 포함한 모든 응답에도 `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`을 일관 적용합니다. 서버의 외부 요청은 HTTPS로만 전송하며 환경변수 프록시와 리다이렉트를 사용하지 않습니다. 외부 응답 본문은 10 MiB로 제한하고, 상위 서비스 오류는 내부 URL이나 응답 본문 없이 표시합니다.

서버가 헤더나 본문을 읽는 제한 시간은 각각 10초이며 동시 연결은 최대 64개로 제한합니다. 외부 조회가 밀려도 화면을 제공할 수 있도록 API는 최대 4개까지 동시에 처리합니다. 처리 중인 요청이 한도에 도달하거나 주소·경로 조회에 필요한 `KAKAO_REST_KEY`가 없을 때는 503을 반환합니다.

## HTTP API

공개 조건은 GET 쿼리로 조회할 수 있습니다. `address`, `instAddress`, `filters`, `myStack`은 모든 메서드에서 URL 쿼리 파라미터로 거부(400)되며 POST JSON 본문에만 허용합니다. 주소가 필수인 `/api/search`, `/api/commute-zone`, `/api/route-detail`은 POST 전용입니다(GET 시 405). POST에는 단일 `Content-Type: application/json`(선택적 `charset=utf-8`)을 지정하세요. 본문 크기 제한은 32 KiB이며 출발지·기관 주소의 입력 한도는 각각 UTF-8 256바이트입니다. 잘못된 JSON이나 입력은 400, 허용되지 않은 메서드는 405, 본문 초과는 413, 지원하지 않는 `Content-Type`은 415, 필수 원천 조회 실패는 502, API 용량 초과 또는 `KAKAO_REST_KEY` 미설정은 503입니다.

| 경로 | 메서드 | 입력과 결과 |
|---|---|---|
| `/api/sigungus` | GET | 전국 광역 구분과 시·군·구 목록 |
| `/api/search` | POST | 필수 `address, sigungu`. `limit`(10·20·30), `only2027`, `filters`, `month, startDate, budae, serviceField`로 거리·티오·일정을 조회합니다. `quota2027Known`으로 티오 조회 실패와 실제 0명을 구분합니다. |
| `/api/competition` | GET, POST | 필수 `sigungu`. `year`(2021~2026), `round`(1·2), `month, budae, seonBokMu, serviceField`, POST 선택 `filters, address, myStack`. 소집일별 지망 경쟁률, 월별 공석과 스택 지원 인원을 반환합니다. |
| `/api/institution-catalog` | GET, POST | 필수 `sigungu`, POST 선택 `address`. 해당 시·군·구의 전체 공개 기관 카탈로그(코드·유형·주소·본청 안내·배제 제한·캐시된 복무분야·선택 직선거리)를 반환합니다. 좌표(`x`/`y`) 및 차량·대중교통 경로는 포함하지 않습니다. |
| `/api/institution-history` | GET | 필수 기관 `code`. 접수년도·회차·소집일별 과거 기록과 연도별 복무분야 정원 |
| `/api/service-fields` | GET | `codes`에 쉼표로 구분한 기관 코드 1~80개. 기관별 분야와 전체 분야 목록 |
| `/api/commute-zone` | POST | 필수 `address, sigungus`(1~6곳). `mode`(transit·car), `maxMinutes`(15~120), `month, budae, serviceField, filters`. 실제 시간 기준 순위와 본청·미확인 목록 |
| `/api/route-detail` | POST | 필수 `address`와 목적지. 목적지는 `sigungu, code` 또는 `instAddress`로 지정합니다. 기관 핀, 교통수단별 시간·구간·제공된 경로 도형을 반환합니다. |
| `/api/portfolio` | GET, POST | `sigungu` 또는 `sigungus`(1~5곳), 선택 `round, months, maxTransitMin`, POST 선택 `myStack, filters, address`. 출발지 좌표 없이 `originAddress`와 후보별 근거·지망 조합을 반환합니다. |
| `/api/compare` | GET, POST | 필수 `targets`(예: `11680:40002830`, 쉼표로 최대 20곳). POST 선택 `address`. 기관별 일정, 분야, 제한, 최근 회차와 통근 비교 |

프로필 필터 이름은 `mental, spine, criminal, asthma, atopy, seizure, tattoo, no_welfare`입니다. 부대 조건은 `all, nonsan, other, none`, 선복무는 `all, Y, N`입니다. 복무분야는 기관 연간 계획을 기준으로 합니다. 화면의 `maxMin`은 공유 링크용 이름이며 API에서는 탭에 따라 `maxMinutes` 또는 `maxTransitMin`을 사용합니다.

지역별 관측 자료, 출시 판단 기준과 구현 현황은 [기획 검토 및 로드맵](docs/PLANNING_IDEAS.md)에 있습니다.

## 기여 · 보안 · 라이선스

- 기여 방법과 개발 불변 원칙은 [CONTRIBUTING.md](CONTRIBUTING.md) 및 [AGENTS.md](AGENTS.md)를 참고하세요.
- 보안 취약점 비공개 제보 절차는 [SECURITY.md](SECURITY.md)를 따릅니다.
- 모든 참여자는 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) 행동 강령을 준수합니다.
- 이 프로젝트는 [MIT License](LICENSE)로 배포됩니다.
