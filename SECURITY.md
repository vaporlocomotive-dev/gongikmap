# 보안 정책 (Security Policy)

## 지원 버전

| 버전 | 보안 업데이트 지원 여부 |
|---|---|
| `0.2.x` | 지원 |
| `< 0.2.0` | 미지원 |

## 취약점 비공개 제보 방법

보안 취약점을 발견하신 경우 **공개 GitHub Issue나 Pull Request에 내용을 게시하지 말고**, 아래 GitHub Private Vulnerability Reporting 채널로 비공개 제보해 주세요.

- 비공개 제보 링크: <https://github.com/vaporlocomotive-dev/gongikmap/security/advisories/new>

제보 시 다음 내용을 포함해 주시면 신속히 확인하고 대응하는 데 큰 도움이 됩니다.

- 취약점 유형과 영향 범위(예: 요청 검증 우회, XSS/CSP 우회, 민감정보 노출, DoS 등)
- 최소 재현 절차(요청 예시 또는 입력 샘플)
- 실행 환경(운영체제, Rust/Node.js 버전, 적용한 환경변수)
- 가능한 경우 수정 아이디어 또는 완화 방안

> **민감정보 보호 주의**: 제보 본문·로그·스크린샷에 실제 Kakao API 키(`KAKAO_REST_KEY`, `~/.config/gongikmap/secrets.env` 내용), 실제 개인 거주지 주소, 병무민원포털 본인인증 세션 정보나 원본 개인 덤프를 **절대 포함하지 마세요**. 가상의 예시 주소와 마스킹된 값만 사용해 주세요.

## 위협 모델 및 보안 범위

공익맵 v2는 사용자의 로컬 머신에서 단독 실행되는 루프백 웹 앱으로 설계되었습니다. 다음 보안 불변 원칙의 위반은 보안 이슈로 다룹니다.

- **루프백 바인딩 및 요청 출처 검증**:
  - IPv4 루프백(`127.0.0.1`)에만 바인딩합니다.
  - 단일 `Host` 헤더 검증, origin-form 요청 대상 검증, `/api` 및 `/api/*`의 단일 `Origin`·`Referer`·`Sec-Fetch-Site` 검증 및 `REQUIRE_SAME_ORIGIN=1` 강제 모드를 유지합니다.
  - 요청 대상 크기(`4096`바이트), `POST` 본문 크기(`32 KiB`), 주소 입력 길이(`256`바이트), API 동시 처리 상한(`4`개)으로 로컬 자원을 보호합니다.
- **브라우저 XSS · CSP 방어**:
  - `Content-Security-Policy`(`default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`) 및 `X-Frame-Options: DENY`를 적용합니다.
  - `innerHTML`, `DOMParser`, 인라인 `<script>`/스타일/이벤트 핸들러를 사용하지 않으며, CSV 수식 인젝션 중화 및 붙여넣기 파서 크기·행열 상한(`512 KiB`, `5,000`행 × `64`열)을 유지합니다.
- **자격 증명 및 민감정보 격리**:
  - `KakaoKey` 로딩 시 `HOME` 경로 검증(절대 경로, 제어문자 및 `..` 거부), `secrets.env` 심볼릭 링크/TOCTOU(`dev`/`ino` 일치)·일반 파일·`64 KiB` 상한·`0600` 권한 경고, 키 형식(공백 없는 출력 가능 ASCII `1..=256`바이트)을 검증합니다.
  - `Authorization: KakaoAK` 헤더는 허용된 공식 Kakao API 경로 3곳으로만 전송하며, `NO_FALLBACK_PROXY=1` 설정 시 외부 폴백 프록시 호출을 차단합니다.
  - 출발지 주소·프로필 제한·스택·붙여넣기 원문은 공유 URL, `localStorage`, 서버 로그에 저장·노출하지 않으며, UI 및 `/api/portfolio` 응답에 원시 좌표를 노출하지 않습니다.

## 보안 범위 외 (Non-Goals)

- **병무민원포털(`mwpt.mma.go.kr`) 인증·접근제어·캡차 우회**: 본인인증이 필요한 외부 포털의 인증 세션 우회, 자동 스크래핑, 접근제어 또는 캡차 우회는 프로젝트 정책상 **엄격히 금지**되며 보안 제보나 기능 요청 대상이 아닙니다.
- **외부 API 자체의 장애 또는 가용성**: `apiv2.gongikmoa.com`, Kakao API, 제3자 폴백 프록시 등 외부 서비스의 일시적 중단이나 응답 정책 변경은 본 저장소의 보안 취약점이 아닙니다.
- **리버스 프록시 오설정**: 본 앱 앞단에 별도 리버스 프록시를 구성하면서 `Host`/`Origin` 재작성이나 본문 제한을 누락해 발생한 문제는 운영 환경 설정 책임에 해당합니다.
