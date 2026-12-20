# 기여 가이드 (Contributing)

공익맵 v2에 관심을 가져주셔서 감사합니다. Pull Request나 Issue를 작성하기 전에 아래 사전 요구사항, 검증 절차, 핵심 불변 원칙을 확인해 주세요. 상세한 아키텍처와 모듈 설명은 [AGENTS.md](AGENTS.md)에 정리되어 있습니다.

## 사전 요구사항

- **Rust**: stable 툴체인 (Edition 2021, `rustfmt`·`clippy` 컴포넌트 포함)
- **Node.js**: 20 이상 (권장 22, 내장 `node:test` 사용)

## 필수 검증 체크리스트

모든 PR은 GitHub Actions CI([.github/workflows/ci.yml](.github/workflows/ci.yml))와 동일한 아래 6개 명령을 모두 통과해야 합니다.

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
for script in web/*.js; do node --check "$script" || exit 1; done
node --test tests/*.test.cjs
cargo build --release --locked
```

> `web/` 디렉터리의 HTML·CSS·JS 파일은 `include_bytes!`로 바이너리에 내장됩니다. 프론트엔드 파일을 수정한 뒤 로컬에서 확인할 때는 반드시 `cargo build --release --locked`(또는 `cargo run --release --locked`)로 다시 빌드하세요.

## 핵심 설계·보안·도메인 불변 원칙

기여 시 다음 원칙을 반드시 지켜주세요(세부 규칙은 [AGENTS.md](AGENTS.md) 참고).

1. **의존성 고정**: `Cargo.toml` 외부 크레이트 4개(`serde`, `serde_json`, `tiny_http`, `ureq`)를 유지하고 새 Rust 크레이트나 npm 런타임 의존성을 추가하지 않습니다.
2. **Strict CSP · 무-XSS 프론트엔드**: `innerHTML`, `DOMParser`, 인라인 `<script>`, 인라인 `style=""`, `onclick=""` 등 인라인 핸들러를 사용하지 않습니다. DOM 생성은 `createElement`/`createElementNS` + `textContent`만 사용합니다.
3. **스크립트 로드 순서 및 Node 테스트 가드 유지**: `web/index.html`의 4개 `<script>` 순서를 변경하지 않으며, Node 테스트 대상 파일의 `typeof document === "undefined"` 가드 이전에는 DOM/`localStorage`에 접근하지 않습니다.
4. **좌표 및 민감정보 비노출**: 위경도(`x`, `y`) 숫자를 UI나 `/api/portfolio` 응답에 노출하지 않습니다. 출발지 주소, 프로필 제한, 스택, 붙여넣기 원문은 `localStorage`·공유 URL·서버 로그에 남기지 않습니다.
5. **병무민원포털 인증 우회 금지**: 본인인증·접근제어·캡차 우회나 비공개 포털 자동 스크래핑 기능은 절대 추가하지 않습니다.
6. **개인 합격확률·당락선 추정 금지**: 개인 합격률(`%`)이나 임의 커트라인을 계산·표시하지 않고, 관측 연도·스택별 실제 1지망 인원·과거 1지망 미달 이력·근거 부족 사유만 사실대로 제공합니다.

## 버그 제보 · 기능 제안 · 보안 제보

- **버그 제보**: [.github/ISSUE_TEMPLATE/bug_report.yml](.github/ISSUE_TEMPLATE/bug_report.yml) 양식을 사용해 주세요. 실제 집 주소, Kakao API 키, 포털 인증 세션 정보는 반드시 제거해야 합니다.
- **기능 제안**: [.github/ISSUE_TEMPLATE/feature_request.yml](.github/ISSUE_TEMPLATE/feature_request.yml) 양식을 사용해 주세요.
- **보안 취약점 제보**: 공개 이슈를 열지 말고 [SECURITY.md](SECURITY.md)의 비공개 제보 절차를 따라 주세요.
- **커뮤니티 행동 강령**: 모든 참여자는 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)를 준수합니다.
