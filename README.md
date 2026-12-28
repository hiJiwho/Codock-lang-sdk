# Codock-lang-sdk

**Codock Language / Runtime SDK 스토어 & 공식 스타터 SDK 5종**
스토어 도메인: **[https://lang.sdks.codock.753210.xyz](https://lang.sdks.codock.753210.xyz)** (`registry.json`: `https://lang.sdks.codock.753210.xyz/registry.json`)

---

## 1. 소개

`Codock-lang-sdk` 는 Codock Studio(`0.9.8+`)에서 Blockly 기반 시각 블록을 다양한 프로그래밍 언어와 네이티브/웹 런타임 프로젝트로 변환·패키징하는 **Language/Runtime SDK (`kind: "lang"`)** 공식 레지스트리 및 스타터 모노레포입니다.

- **5종 공식 스타터 SDK 풀 구현**: `html-ts`, `electron`, `flutter`, `java`, `python-cef`
- **`<sdk-id>.*` 블록 네임스페이스 규칙**: 모든 SDK 블록 식별자를 `<sdk-id>.<snake_case>` 로 정규화하고 위반 시 `build_registry` / `verify_registry` 에서 fail-closed 차단
- **결정적(Deterministic) ZIP + 이중 SHA-256 무결성 검증**: 순환 참조 없는 매니페스트 페이로드 해시 + 배포용 비-ZIP64 패키지 해시
- **보안 하드닝**: 경로 순회·심볼릭링크(중간 경로 포함)·깊은 JSON 프로토타입 오염·ZIP bomb(압축비/크기 상한)·ZIP64 마커 차단
- **Zero-Dependency 레지스트리 빌더**: Node.js 18+ 내장 모듈(`node:crypto`, `node:zlib`, `node:fs`)만으로 빌드·검증·테스트
- **오픈 서드파티 생태계 & `"미검증"` 배지 정책**: 제한 없이 PR로 외부 SDK를 등록하되, 매니페스트(`sdk.manifest.json`)의 `verified`/`official`/`badge` 자가선언은 차단(`E_VERIFIED_SPOOFING`)하고 공식 레지스트리 allowlist 정책에 따라 서드파티 패키지에는 스토어에 **`"미검증"`** 배지를 자동 표시

---

## 2. 저장소 구조

```text
Codock-lang-sdk/
├── sdks/
│   ├── html-ts/              # HTML5 + TypeScript (targets: ["web"], prefix: html-ts.*)
│   ├── electron/             # Electron 데스크톱 (targets: ["desktop"], prefix: electron.*)
│   ├── flutter/              # Flutter 멀티플랫폼 (targets: ["desktop", "mobile", "web"], prefix: flutter.*)
│   ├── java/                 # Java JVM 17+ (targets: ["jvm"], prefix: java.*)
│   └── python-cef/           # Python + CEF 데스크톱 UI (targets: ["desktop"], prefix: python-cef.*)
│       ├── sdk.manifest.json # SDK 매니페스트 (kind: "lang", sha256, entry, targets)
│       ├── blocks/           # Blockly 블록 정의(blocks.json) + 코드 생성 엔트리(index.mjs)
│       ├── templates/        # 실제 빌드·실행 가능한 Hello World 스타터 프로젝트
│       └── build/            # 빌드·검증 스크립트(verify.mjs) + build-report.json
├── packages/                 # 결정적 비-ZIP64 배포 아카이브 (<id>-<version>.zip)
├── scripts/
│   ├── zip_util.mjs          # 순수 Node 결정적 ZIP 생성기/검증기, 보안 가드 & SHA-256 유틸
│   ├── build_registry.mjs    # fail-closed 매니페스트·블록 검증 + ZIP 패키징 + registry.json 생성
│   ├── verify_registry.mjs   # 매니페스트·블록·ZIP·이중 SHA-256 무결성 재검증
│   └── test_registry.mjs     # <sdk-id>.* 접두사, 보안(ZIP bomb/경로순회/심볼릭링크/프로토타입오염), 코드생성 테스트
├── docs/
│   ├── index.html            # 한국어 SDK 스토어 정적 카탈로그 웹페이지
│   ├── CREATE_SDK.md         # "3분 만에 SDK 만들기" 가이드
│   ├── registry.json         # 정적 사이트 서빙용 레지스트리 인덱스
│   ├── CNAME                 # lang.sdks.codock.753210.xyz
│   └── .nojekyll
├── .github/workflows/ci.yml  # PR 및 main / feat/** 푸시 자동 검증 워크플로우
├── registry.json             # 루트 레지스트리 인덱스
├── VERIFICATION.md           # 5종 Hello World 실제 빌드·실행/대체 정적 검증 리포트
├── package.json
└── LICENSE                   # MIT
```

---

## 3. 공식 Language/Runtime SDK 5종 목록

| ID | 이름 | 버전 | `targets` | 블록 접두사 (개수) | 검증 상태 | 출력/런타임 요약 |
| --- | --- | :---: | --- | :---: | :---: | --- |
| `html-ts` | HTML + TypeScript | `1.0.0` | `["web"]` | `html-ts.*` (5) | 공식 검증됨 (`true`) | TypeScript 컴파일 + 정적 웹 DOM 렌더링 |
| `electron` | Electron Desktop | `1.0.0` | `["desktop"]` | `electron.*` (4) | 공식 검증됨 (`true`) | Electron `BrowserWindow` + Preload 격리 데스크톱 앱 |
| `flutter` | Flutter | `1.0.0` | `["desktop", "mobile", "web"]` | `flutter.*` (4) | 공식 검증됨 (`true`) | Dart/Flutter Material 위젯 트리 & 멀티플랫폼 빌드 |
| `java` | Java | `1.0.0` | `["jvm"]` | `java.*` (4) | 공식 검증됨 (`true`) | `javac` 컴파일 + 실행 가능 JAR 패키징 (`java -jar`) |
| `python-cef` | Python + CEF | `1.0.0` | `["desktop"]` | `python-cef.*` (3) | 공식 검증됨 (`true`) | Python + Chromium Embedded Framework(`cefpython3`) 데스크톱 UI |

5종 전부의 실제 빌드/실행 및 대체 정적 검증 로그와 명령어는 [`VERIFICATION.md`](./VERIFICATION.md) 에 기록되어 있습니다.

---

## 4. 비순환(Non-Circular) SHA-256 무결성 설계

`sdk.manifest.json` 내부에 자기 자신의 파일 해시를 넣으면 해시가 바뀌는 **순환 참조(Circular Hash)** 문제가 발생합니다. 이를 방지하기 위해 본 저장소는 **페이로드 해시**와 **패키지 ZIP 해시**를 명확히 분리합니다:

1. **`sdk.manifest.json` 의 `sha256` (엔트리·페이로드 번들 해시)**:
   - `sdk.manifest.json` 자신을 제외한 `files[]` 배열의 모든 파일에 대해 `codock-lang-sdk-payload-v1\n` 헤더와 정렬된 `<상대경로>\0<파일바이트_sha256>\0<바이트길이>\n` 레코드를 결합하여 계산한 SHA-256(64 hex)입니다.
   - `files[]` 에 `sdk.manifest.json` 을 포함하는 것은 검증기에서 명시적으로 차단됩니다.
2. **`registry.json` 의 `packages[].sha256` (배포 패키지 ZIP 해시)**:
   - 확정된 `sdk.manifest.json` 과 `files[]` 전체를 고정 타임스탬프(`1980-01-01 00:00:00`), 정렬된 POSIX 상대 경로, 표준 32비트 헤더(**비-ZIP64**)로 압축한 `packages/<id>-<version>.zip` 파일 자체의 바이트 SHA-256입니다.
   - 사용자는 `shasum -a 256 packages/<id>-<version>.zip` 명령만으로 `registry.json` 의 `sha256` 과 즉시 대조할 수 있습니다.

---

## 5. 설치 · 레지스트리 빌드 · 검증 · 테스트

외부 npm 의존성이 없으므로 **Node.js 18+** 만 있으면 즉시 실행됩니다.

```bash
# 전체 SDK 매니페스트·블록 검증 + 결정적 ZIP 생성 + registry.json / docs/registry.json 갱신
npm run build:registry

# 단위·보안 테스트 (<sdk-id>.* 접두사, ZIP bomb, 경로순회, 심볼릭링크, 프로토타입 오염) + 무결성 재검증
npm test

# 매니페스트 스키마, 블록 접두사, 페이로드 SHA-256, ZIP CRC32/비-ZIP64/SHA-256 단독 재검증
npm run verify

# 각 SDK 개별 Hello World 빌드 + 실행 스모크 검증
node sdks/html-ts/build/verify.mjs
node sdks/electron/build/verify.mjs
node sdks/flutter/build/verify.mjs
node sdks/java/build/verify.mjs
node sdks/python-cef/build/verify.mjs
```

---

## 6. 서드파티(3rd-Party) 오픈 정책 및 `"미검증"` 배지

- 누구나 새 언어/런타임 SDK를 PR로 자유롭게 등록할 수 있습니다.
- `sdk.manifest.json` 에는 `verified` · `official` · `badge` 키를 작성하지 않습니다(자가선언 시 `E_VERIFIED_SPOOFING` 오류로 fail-closed 거부). `registry.json` 의 `verified`/`badge` 값은 공식 레지스트리 allowlist 정책이 결정하며, 서드파티 패키지는 자동으로 **`"미검증"`** 배지(`verified: false`)가 부여됩니다.
- 제작 방법은 **[`docs/CREATE_SDK.md` (3분 만에 SDK 만들기)](./docs/CREATE_SDK.md)** 를 참고하세요.

---

## 7. 라이선스

[MIT License](./LICENSE) © 2026 hiJiwho
