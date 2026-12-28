# 3분 만에 Codock Language/Runtime SDK 만들기

이 가이드는 누구나 제한 없이 **Codock Language/Runtime SDK (`kind: "lang"`)** 를 제작하고 공식 스토어(`https://lang.sdks.codock.753210.xyz`)에 등록하는 **4단계(약 3분)** 절차를 안내합니다.

> **3rd-Party 오픈 & `"미검증"` 배지 정책**
> Codock Language SDK 스토어는 서드파티 기여를 제한 없이 오픈합니다.
> `sdk.manifest.json` 에는 `verified` · `official` · `badge` 키를 작성하지 않습니다(자가선언 시 `E_VERIFIED_SPOOFING`으로 거부됩니다). `verified`/`badge` 상태는 공식 레지스트리 allowlist 정책이 결정하며, 외부 기여 SDK에는 스토어(`registry.json` 및 UI)에 **`"미검증"`** 배지가 자동으로 표시됩니다.

---

## 1단계: 기존 스타터 SDK 복사 (30초)

저장소를 포크/클론한 뒤 `sdks/` 아래에서 가장 비슷한 공식 스타터 SDK 폴더를 복사합니다.
SDK 폴더 이름은 반드시 **소문자 kebab-case** (`^[a-z0-9]+(?:-[a-z0-9]+)*$`)여야 합니다.

```bash
git checkout -b feat/add-my-lang-sdk
cp -R sdks/html-ts sdks/my-lang-sdk
```

필수 폴더 구성은 다음과 같습니다:

```text
sdks/my-lang-sdk/
├── sdk.manifest.json     # SDK 메타데이터 + 페이로드 sha256
├── blocks/
│   ├── blocks.json       # Blockly 블록 정의 (<sdk-id>.* 접두사 + {{ARG}} 치환 템플릿)
│   └── index.mjs         # Codock Studio 진입 모듈 (entry)
├── templates/            # 실제 빌드·실행 가능한 Hello World 스타터 프로젝트
└── build/
    ├── verify.mjs        # 빌드·실행 스모크 검증 스크립트
    └── build-report.json # 검증 리포트
```

---

## 2단계: `sdk.manifest.json` 및 `<sdk-id>.*` 블록·템플릿 작성 (90초)

### 2-1. `sdk.manifest.json` 작성

`sdks/my-lang-sdk/sdk.manifest.json` 을 열어 `id`, `name`, `targets`, `files` 등을 수정합니다.

- **`id`**: 폴더 이름(`my-lang-sdk`)과 정확히 일치해야 합니다 (`sys-`, `mod-` 접두사 금지).
- **`kind`**: 반드시 `"lang"` 으로 지정합니다.
- **`sha256`**: 처음 작성할 때 `"AUTO"` 로 두면 3단계 `build_registry.mjs` 실행 시 `files[]` 전체의 결정적 페이로드 해시(64자 hex)로 자동 계산·기록됩니다.
- **`files`**: 패키지 ZIP에 포함할 정규화된 상대 POSIX 경로 목록입니다 (**순환 해시 방지를 위해 `sdk.manifest.json` 자신은 `files` 에 넣지 않습니다**). `blocks/blocks.json`, `entry`, `templates/*`, `build/*` 가 포함되어야 합니다.
- **`verified` / `official` / `badge` 금지**: 매니페스트에 신뢰·배지 필드를 자가선언하면 `E_VERIFIED_SPOOFING`으로 거부됩니다. `registry.json` 의 `verified`/`badge` 값은 공식 레지스트리 allowlist 정책이 자동 산출합니다(서드파티는 **`미검증`**).

```json
{
  "schemaVersion": 1,
  "id": "my-lang-sdk",
  "name": "My Language Runtime",
  "version": "1.0.0",
  "kind": "lang",
  "description": "나만의 언어/런타임 타깃 코드를 생성하는 Codock Language SDK",
  "author": "your-github-id",
  "developer": {
    "name": "Your Name",
    "github": "https://github.com/your-github-id"
  },
  "license": "MIT",
  "entry": "blocks/index.mjs",
  "targets": ["web"],
  "apiVersion": "1.0.0",
  "minCodockVersion": "0.9.8",
  "sha256": "AUTO",
  "files": [
    "blocks/blocks.json",
    "blocks/index.mjs",
    "build/build-report.json",
    "build/verify.mjs",
    "templates/index.html"
  ],
  "compatibility": {
    "bdmSchemaVersion": 3,
    "minBodockKernelVersion": "0.8.0.0"
  }
}
```

### 2-2. `<sdk-id>.*` 블록 접두사 규칙 (필수 · fail-closed)

다른 SDK의 블록 식별자와 충돌하지 않도록 `blocks/blocks.json` 의 모든 블록 `type` 은 반드시 **`<sdk-id>.<snake_case>`** 형식(`^<sdk-id>\.[a-z][a-z0-9_]{1,63}$`)을 따라야 합니다.

- `blocks/blocks.json` 최상위 `sdkId` 는 `sdk.manifest.json` 의 `id` 와 정확히 일치해야 합니다.
- 예: `id: "my-lang-sdk"` 인 경우 → `my-lang-sdk.on_start`, `my-lang-sdk.print_text`
- `codeTemplate` 안의 `{{ARG}}` 플레이스홀더는 해당 블록의 `args[].name` 에 선언된 이름만 사용할 수 있습니다.
- `blocks/index.mjs` 는 `generateHelloWorld()` 에서 `"Hello, Codock!"` 이 포함된 타깃 코드를 생성해야 합니다.
- 접두사 규칙 위반, 중복 블록 ID, 선언되지 않은 플레이스홀더가 있으면 `build_registry.mjs` 및 `verify_registry.mjs` 가 즉시 **fail-closed** 로 차단합니다.

### 2-3. 보안 및 패키징 제약

- **경로 안전성**: 절대 경로(`/`), 상위 디렉터리 순회(`..`), 역슬래시(`\`), 제어 문자, **심볼릭링크**(중간 디렉터리 포함) 전면 금지
- **JSON 안전성**: 중첩 객체·배열 포함 `__proto__`, `constructor`, `prototype` 키 및 과도한 중첩(16단계 초과) 차단
- **결정적 비-ZIP64 아카이브**: 고정 DOS 타임스탬프(`1980-01-01 00:00:00`), UTF-8 경로 정렬, 단일 파일 10 MiB / 전체 32 MiB / 아카이브 16 MiB / 압축비 100배 상한(ZIP bomb 방어)

---

## 3단계: 개별 검증 · 레지스트리 빌드 · 무결성 테스트 (30초)

Node.js 18 이상에서 별도 npm 의존성 설치 없이 바로 실행합니다:

```bash
# 1) 새 SDK Hello World 스모크 검증 -> build/build-report.json 생성
node sdks/my-lang-sdk/build/verify.mjs

# 2) 매니페스트·<sdk-id>.* 블록 검증 + 페이로드 sha256 갱신 + 결정적 ZIP + registry.json 갱신
npm run build:registry
# (또는 node scripts/build_registry.mjs)

# 3) 단위·보안 테스트 + ZIP 구조(비-ZIP64·ZIP bomb·CRC32) 및 이중 SHA-256 무결성 검증
npm test
# (또는 node scripts/test_registry.mjs && node scripts/verify_registry.mjs)
```

실행이 성공하면 다음 파일들이 자동 생성·갱신됩니다:
- `sdks/my-lang-sdk/sdk.manifest.json` (`sha256` 64자 hex 확정)
- `packages/my-lang-sdk-1.0.0.zip` (결정적 비-ZIP64 아카이브)
- `registry.json` 및 `docs/registry.json` (바이트 단위 동일)

---

## 4단계: Pull Request 제출 (30초)

생성된 `sdks/my-lang-sdk/`, `packages/my-lang-sdk-1.0.0.zip`, `registry.json`, `docs/registry.json` 을 함께 커밋하고 PR을 생성합니다.

```bash
git add sdks/my-lang-sdk packages/my-lang-sdk-1.0.0.zip registry.json docs/registry.json
git commit -m "feat(sdk): add my-lang-sdk language SDK"
git push -u origin feat/add-my-lang-sdk
gh pr create --base main --title "feat(sdk): add my-lang-sdk"
```

PR 또는 `feat/**` 브랜치 푸시 시 GitHub Actions CI(`.github/workflows/ci.yml`)가 자동으로 단위·보안 테스트, `<sdk-id>.*` 블록 접두사 검증, 결정적 ZIP 재현성(`git diff --exit-code`), SHA-256 무결성, 5종 코드 생성 스모크를 실행합니다.
