# 블로그 대표 기술 글

`src/featured-posts.json`에 홈에 노출하는 글 ID 세 개를 순서대로 저장합니다. 초기값은 기존 대표 글 세 편이며 Pinpoint 실시간 조회 Redis 글이 첫 번째입니다. 일반 글 발행이나 집계 실패 때도 마지막으로 저장한 순서를 사용합니다. 선정된 글을 삭제하거나 일상 글로 분류하면 같은 파일의 ID도 수정하세요.

## 개인 GA4 연결

1. 개인 Google Analytics 계정에서 보고 시간대가 **대한민국 (Asia/Seoul)** 인 GA4 속성을 만들고 `https://smilu97.github.io` 웹 데이터 스트림을 추가합니다.
2. 개인 Google Cloud 프로젝트에서 Google Analytics Data API(`analyticsdata.googleapis.com`)를 활성화하고 OAuth 동의 화면을 프로덕션으로 게시합니다. 데스크톱 OAuth 클라이언트를 만들고 GA4 속성에 액세스할 수 있는 본인 계정으로 `https://www.googleapis.com/auth/analytics.readonly` 권한에 동의해 오프라인 리프레시 토큰을 발급받습니다.
3. GitHub 저장소의 **Settings → Secrets and variables → Actions**에 다음을 등록합니다.
   - **Variables**의 `PUBLIC_GA4_MEASUREMENT_ID`에 웹 스트림의 공개 측정 ID(`G-…`).
   - **Secrets**의 `GA4_PROPERTY_ID`에 GA4 속성의 숫자 ID.
   - **Secrets**의 `GA4_OAUTH_CLIENT_ID`, `GA4_OAUTH_CLIENT_SECRET`, `GA4_OAUTH_REFRESH_TOKEN`에 각각 OAuth 클라이언트 ID, 클라이언트 보안 비밀, 리프레시 토큰.
4. **Actions → Deploy GitHub Pages → Run workflow**에서 `main`을 선택하고 `Refresh featured posts from GA4`를 끈 채 실행합니다. 배포 후 GA4 실시간 보고서에서 방문 수집을 확인합니다. 집계 데이터가 쌓이면 같은 입력을 켜고 실행해 순위를 갱신할 수 있습니다.

GA4 표준 기능과 공개 GitHub 저장소의 표준 러너를 사용합니다. 스케줄은 매일 한국시간 오전 3시 17분입니다. 세 기간을 조회하며 순서가 달라질 때만 글 ID를 커밋하고 배포합니다. OAuth 자격 증명과 집계값은 집계 프로세스에서만 사용합니다. GitHub는 공개 저장소가 60일간 비활성 상태일 때 예약 실행을 중지할 수 있습니다.

## 선정 기준

- GA4 보고 시간대를 한국시간으로 맞춥니다. 수집 처리 지연을 고려해 한국시간 기준 3일 전을 종료일로 쓰고, 종료일을 포함한 30일·7일과 그 직전 7일을 비교합니다.
- 사이트 호스트의 글 경로만 집계하고 쿼리, 프래그먼트, 끝 슬래시, `index.html`을 정규화한 뒤 같은 글의 조회와 참여 시간을 합칩니다.
- 후보는 기간 종료일까지 발행된 기술 글이며 30일 조회가 10회 이상이어야 합니다. Pinpoint Redis 글은 고정 슬롯에 사용합니다.
- 두 번째 자리는 종합점수 최고점입니다. 30일 조회 40%, 7일 조회 30%, 30일 조회 1회당 평균 참여 시간 20%는 각각 후보 최댓값으로 나눕니다. 발행 후 30일에 걸쳐 1에서 0으로 감소하는 신규성의 비중은 10%입니다.
- 세 번째 자리는 남은 후보 중 7일 조회가 5회 이상이고 `(최근 7일 조회 − 직전 7일 조회) / max(직전 7일 조회, 5)`가 가장 높은 글입니다. 상승률 동률은 종합점수로, 종합점수 동률은 글 ID 오름차순으로 해결합니다.
- 유효한 보고서에서 빠진 경로는 조회 0으로 처리합니다. 표본 부족, 잘린 보고서, 집계 시간대 불일치 또는 API 오류가 발생하면 기존 선정을 유지합니다.

# Mermaid 다이어그램

글에 ` ```mermaid ` 코드 블록을 쓰면 빌드할 때 인라인 SVG로 바뀝니다(`src/markdown/mermaid.mjs`). 브라우저에서 실행하는 스크립트는 없습니다.

- `flowchart`, `stateDiagram-v2`, `sequenceDiagram`, `classDiagram`, `erDiagram`, `xychart-beta`를 지원합니다. 문법 오류나 지원하지 않는 종류가 있으면 빌드가 실패합니다.
- 색은 `src/styles/site.css`의 `--diagram-*` 변수로 바꿉니다.
- 플러그인 코드를 고친 뒤 로컬 빌드에 반영되지 않으면 `npx astro build --force`로 콘텐츠 캐시를 비웁니다.

# 라이트·다크 테마

기본은 운영체제 설정을 따르고, 머리글의 버튼으로 바꾼 선택은 브라우저 `localStorage`의 `theme`에 저장합니다. 운영체제 설정과 같은 테마를 고르면 저장값을 지우고 다시 운영체제를 따릅니다. 색은 `src/styles/site.css` 맨 위의 `light-dark(라이트, 다크)` 변수에서만 정의합니다.

## 이미지

- **다크용 이미지:** `public/images/diagrams/foo.webp` 옆에 `foo.dark.webp`를 두면, 글의 `![설명](/images/diagrams/foo.webp)`가 테마에 맞는 이미지로 바뀝니다. 다크용이 없으면 원본을 그대로 씁니다. Markdown 이미지 문법에만 적용되며 `<img>` 태그는 바꾸지 않습니다.
- **수식:** 흰 바탕에 검은 글자뿐인 이미지는 `<img class="ink" …>`로 쓰면 다크 모드에서 색이 반전됩니다.
- 다크용 이미지만 추가했을 때는 콘텐츠 캐시 때문에 로컬에서 바로 보이지 않을 수 있습니다. `npx astro build --force`로 다시 빌드하세요.
