# 3분 만에 Codock Language/Runtime SDK 만들기

이 가이드는 누구나 제한 없이 **Codock Language/Runtime SDK (`kind: "lang"`)** 를 제작하고 공식 스토어(`https://lang.sdks.codock.753210.xyz`)에 등록하는 **4단계(약 3분)** 절차를 안내합니다.

> **3rd-Party 오픈 & `"미검증"` 배지 정책**
> Codock Language SDK 스토어는 서드파티 기여를 제한 없이 오픈합니다.
> 외부 기여 SDK는 매니페스트에 `"verified": false` 로 제출하며, 스토어 UI에 **`"미검증"`** 배지가 자동으로 표시됩니다. 이후 메인테이너의 보안·실행 검증을 통과하면 `"verified": true` 로 승격할 수 있습니다.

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
│   ├── blocks.json       # Blockly 블록 정의 ({{ARG}} 치환 템플릿)
│   └── index.mjs         # Codock Studio 진입 모듈 (entry)
├── templates/            # 실제 빌드·실행 가능한 Hello World 스타터 프로젝트
└── build/
    ├── verify.mjs        # 빌드·실행 스모크 검증 스크립트
    └── build-report.json # 검증 리포트
```

---

## 2단계: `sdk.manifest.json` 및 블록/템플릿 작성 (90초)

`sdks/my-lang-sdk/sdk.manifest.json` 을 열어 `id`, `name`, `targets`, `files`, `verified` 등을 수정합니다.

- **`id`**: 폴더 이름(`my-lang-sdk`)과 정확히 일치해야 합니다 (`sys-`, `mod-` 접두사 금지).
- **`kind`**: 반드시 `"lang"` 으로 지정합니다.
- **`sha256`**: 처음 작성할 때 `"AUTO"` 로 두면 3단계 `build_registry.mjs` 실행 시 `files[]` 전체의 결정적 페이로드 해시(64자 hex)로 자동 계산·기록됩니다.
- **`files`**: 패키지 ZIP에 포함할 상대 경로 목록입니다 (**순환 해시 방지를 위해 `sdk.manifest.json` 자신은 `files` 에 넣지 않습니다**).
- **`verified`**: 서드파티 제출 시 `false` 로 설정합니다 (스토어에 **`미검증`** 배지 노출).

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
  },
  "verified": false
}
```

`blocks/blocks.json` 에 블록과 `{{ARG}}` 치환용 `codeTemplate` 을 정의하고, `blocks/index.mjs` 의 `generateHelloWorld()` 가 `"Hello, Codock!"` 코드를 생성하도록 맞춰 줍니다.

---

## 3단계: 레지스트리 & 결정적 ZIP 빌드 및 검증 (30초)

Node.js 18 이상에서 별도 패키지 설치 없이 바로 실행합니다:

```bash
# 1) 매니페스트 검증 + 페이로드 sha256 갱신 + packages/<id>-<version>.zip 생성 + registry.json 갱신
node scripts/build_registry.mjs

# 2) ZIP 구조(비-ZIP64·경로 안전성·CRC32) 및 SHA-256 무결성 재검증
node scripts/verify_registry.mjs
```

실행이 성공하면 다음 파일들이 자동 생성·갱신됩니다:
- `sdks/my-lang-sdk/sdk.manifest.json` (`sha256` 64자 hex 확정)
- `packages/my-lang-sdk-1.0.0.zip` (결정적 비-ZIP64 아카이브)
- `registry.json` 및 `docs/registry.json`

> 매니페스트 필수 필드가 누락되었거나 파일이 존재하지 않으면 `build_registry.mjs` 는 즉시 비정상 종료(**fail-closed**)합니다.

---

## 4단계: Pull Request 제출 (30초)

생성된 `sdks/my-lang-sdk/`, `packages/my-lang-sdk-1.0.0.zip`, `registry.json`, `docs/registry.json` 을 함께 커밋하고 PR을 생성합니다.

```bash
git add sdks/my-lang-sdk packages/my-lang-sdk-1.0.0.zip registry.json docs/registry.json
git commit -m "feat(sdk): add my-lang-sdk language SDK"
git push -u origin feat/add-my-lang-sdk
gh pr create --base main --title "feat(sdk): add my-lang-sdk"
```

PR이 올라오면 GitHub Actions CI(`.github/workflows/ci.yml`)가 자동으로 매니페스트 스키마, 결정적 ZIP 재현성, SHA-256 무결성을 검증합니다!
