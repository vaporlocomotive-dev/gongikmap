## 요약

<!-- 변경 목적과 핵심 내용을 간결하게 작성해 주세요. -->

## 관련 이슈

<!-- 예: Closes #123 (해당 시 기재) -->

## 필수 CI 검증 체크리스트

- [ ] `cargo fmt --check`
- [ ] `cargo clippy --locked --all-targets -- -D warnings`
- [ ] `cargo test --locked`
- [ ] `for script in web/*.js; do node --check "$script" || exit 1; done`
- [ ] `node --test tests/*.test.cjs`
- [ ] `cargo build --release --locked`

## 보안 · 도메인 불변 원칙 체크리스트

- [ ] `Cargo.toml` 외부 크레이트 4개 상한 및 npm 런타임 무의존성 원칙을 유지했습니다.
- [ ] `innerHTML`, `DOMParser`, 인라인 `<script>`/스타일/이벤트 핸들러를 사용하지 않았으며 Strict CSP를 준수합니다.
- [ ] 위경도(`x`, `y`) 원시 좌표를 UI 및 `/api/portfolio` 응답에 노출하지 않습니다.
- [ ] 출발지 주소·프로필 필터·스택·붙여넣기 원문을 공유 URL, `localStorage`, 서버 로그에 저장·노출하지 않습니다.
- [ ] 병무민원포털 인증·접근제어·캡차 우회 및 개인 합격확률/커트라인 추정을 포함하지 않습니다.
- [ ] `web/` 자산 변경 시 `include_bytes!` 반영을 위해 릴리스 재빌드 및 확인을 완료했습니다(해당 시).
