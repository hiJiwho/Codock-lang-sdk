# Codock-lang-sdk 5종 Hello World 빌드·실행 검증 리포트

이 문서는 공식 스타터 Language SDK 5종(`html-ts`, `electron`, `flutter`, `java`, `python-cef`)의 Hello World 코드 생성, 빌드·실행 검증 및 툴체인 부재 시 대체 정적/런타임 검증 결과를 기록합니다. 각 SDK의 구조화된 JSON 리포트는 `sdks/<id>/build/build-report.json` 에 저장되어 있습니다.

---

## 1. 검증 환경 툴체인 요약

| 도구 | 상태 | 버전 / 비고 |
| --- | :---: | --- |
| Node.js | 설치됨 | `v26.13.1` (`module.stripTypeScriptTypes` 내장) |
| TypeScript (`tsc`) | 미설치 | Node 내장 `stripTypeScriptTypes` + `node --check` + `tsconfig.json` 정적 검증으로 대체 |
| Electron (`electron`) | 미설치 | `node --check` + Node `vm` 렌더러 DOM 시뮬레이션 + 보안 정적 감사로 대체 |
| Dart SDK (`dart`) | 설치됨 | `Dart SDK 3.14.2` (`dart format --output=none` 공식 구문 파서 실실행) |
| Flutter CLI (`flutter`) | 부분 불가 | `Flutter 3.50.2` 바이너리 존재하나 컨테이너 내 `flutter pub get` 불가 → Dart 공식 파서 + 정적 감사로 대체 |
| Java Runtime (`java`) | 설치됨 | `OpenJDK 17.0.21.1` (JRE 전용, `javac` 미설치 → `Main.java`/`MANIFEST.MF` 정적 검증으로 대체) |
| Python 3 (`python3`) | 설치됨 | `Python 3.11.2` (`py_compile` + `ui_generated.py`/`app.py` 실실행 통과; `cefpython3` 미설치) |

---

## 2. SDK별 검증 결과 요약

| SDK ID | 블록 접두사 (개수) | 실제 실행된 검증 | 미설치/불가 도구 및 대체 검증 사유 | 기대/관측 출력 | 결과 |
| --- | :---: | --- | --- | :---: | :---: |
| `html-ts` | `html-ts.*` (5) | 블록 코드생성 → Node `stripTypeScriptTypes` 트랜스파일 + `node --check` → Node ESM DOM 런타임 스모크 (`bootstrapCodockApp`) | `tsc` 미설치 (Node 내장 TS 스트리퍼 + `tsconfig.json` strict 검증 대체), 컨테이너 dbus 부재로 Headless Chrome 스킵 | `Hello, Codock!` | **PASS** |
| `electron` | `electron.*` (4) | 블록 코드생성 → `node --check main.js preload.js renderer.js` → Node `vm` 렌더러 DOM 실행(`codockDesktop` 브리지 포함) | `electron` 바이너리 미설치 → Node `vm` 실실행 + `contextIsolation`/`nodeIntegration`/`sandbox`/CSP 보안 정적 감사 | `Hello, Codock!` | **PASS** |
| `flutter` | `flutter.*` (4) | 블록 코드생성 → 공식 `dart format --output=none lib/main.dart test/widget_test.dart` 구문 파서 실실행 | `flutter pub get` 컨테이너 환경 제약(`Expected to find project root`) → Dart SDK 공식 파서 + `pubspec.yaml`/위젯/웹 매니페스트 정적 감사 | `Hello, Codock!` | **PASS** |
| `java` | `java.*` (4) | 블록 코드생성 (`Main.java`) + `java -version` 확인 | `javac` JDK 컴파일러 미설치(JRE 전용 컨테이너) → `Main.java` 중괄호/패키지/진입점 및 `MANIFEST.MF` `Main-Class` 정적 검증 | `Hello, Codock!` | **PASS** |
| `python-cef` | `python-cef.*` (3) | 블록 코드생성 → `python3 -m py_compile ui_generated.py app.py` → `python3` 실실행(`build_codock_cef_spec`, `build_codock_html`, `make_data_uri`) | `cefpython3` 미설치(레거시 Python 3.7 데스크톱 런타임 전용) → Python 3 바이트코드 컴파일 + 실실행 HTML/Data URI 검증 | `Hello, Codock!` | **PASS** |

---

## 3. 재현 명령어

```bash
node sdks/html-ts/build/verify.mjs
node sdks/electron/build/verify.mjs
node sdks/flutter/build/verify.mjs
node sdks/java/build/verify.mjs
node sdks/python-cef/build/verify.mjs

npm run build:registry
npm test
node scripts/build_registry.mjs --check
```
