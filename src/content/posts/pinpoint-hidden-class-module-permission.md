---
title: "Named 모듈에서 람다 추적이 조용히 사라진 이유 — Hidden Class와 JPMS 모듈 권한 경계"
description: "Pinpoint 이슈 #10358과 PR #10396을 출발점으로, Java 16+ Hidden Class 람다 계측에서 className이 null로 전달되는 구조와 JPMS addReads·addExports 권한 부여 경로, 그리고 구분자 불일치로 addExports가 건너뛰어지는 함정까지 OpenJDK 21 실측으로 정리한다."
topic: "Pinpoint APM · Java"
date: 2026-12-23T21:00:00+09:00
category: "기술"
work: naver
---

Java 애플리케이션에 Pinpoint Agent를 붙였을 때 `ExecutorService`로 넘긴 람다 내부 호출만 Call Tree에서 통째로 빠지는 문제가 [Pinpoint 이슈 #10358](https://github.com/pinpoint-apm/pinpoint/issues/10358)로 보고되었다. 애플리케이션은 예외 없이 정상 동작했고, 스레드 풀 없이 직접 호출하면 추적이 잘 잡혔다. 에이전트 로그를 열어 보고서야 `ClassFileTransformerModuleHandler.getPackageName`에서 `NullPointerException: fqcn`이 발생해 람다 바이트코드 변환이 매번 실패하고 있었다는 사실이 드러났다.

이 글은 해당 이슈를 해결한 [PR #10396](https://github.com/pinpoint-apm/pinpoint/pull/10396)(커밋 [`c872b29e58`](https://github.com/pinpoint-apm/pinpoint/commit/c872b29e585a631c6ec6ff7e0bb6864a544fb12e))과 후속 정리 커밋 [`333212def9`](https://github.com/pinpoint-apm/pinpoint/commit/333212def95da2fd95cab0d6823c861c68c47fd0)의 1차 소스코드를 출발점으로 세 가지를 정리한다.

1. Java 16+ 환경에서 람다 클래스가 일반 `ClassFileTransformer`가 아니라 별도 우회 경로로 들어오며 `className`이 `null`이 되는 이유
2. 같은 `null` 인자가 클래스패스(Unnamed 모듈)에서는 문제없이 통과하다가 `module-info.java`를 가진 Named 모듈에서만 실패하는 구조
3. PR #10396 이후에도 `ensureClassName`이 돌려주는 이름 형식(`.`)과 `getPackageName`이 기대하는 구분자(`/`)가 어긋나 `addReads`는 실행되지만 `addExports`는 조용히 건너뛰어지는 코드 수준 함정과 OpenJDK 21 실측 결과

---

## Java 16+ 람다는 왜 일반 `ClassFileTransformer`를 거치지 않는가

일반 클래스가 로딩될 때 JVM은 등록된 [`ClassFileTransformer.transform`](https://docs.oracle.com/en/java/javase/21/docs/api/java.instrument/java/lang/instrument/ClassFileTransformer.html)을 호출하며 `module`, `loader`, 그리고 `/` 구분자 기반의 JVM 내부 클래스 이름(`className`, 예: `demo/exported/ExportedService`)을 함께 넘겨준다.

하지만 람다 표현식이 런타임에 생성하는 클래스는 이 경로를 타지 않는다. JDK 15의 [JEP 371(Hidden Classes)](https://openjdk.org/jeps/371) 도입 이후, 특히 Java 16부터 `java.lang.invoke.InnerClassLambdaMetafactory`는 람다 구현 클래스를 [`MethodHandles.Lookup.defineHiddenClass`](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/invoke/MethodHandles.Lookup.html) 및 `defineHiddenClassWithClassData`로 정의한다. Hidden Class는 클래스로더의 일반 이름 조회 테이블에 등록되지 않으며, 정의 시점에 표준 `ClassFileTransformer` 콜백도 호출되지 않는다.

따라서 Pinpoint Agent가 `Runnable`이나 `Callable` 람다에 비동기 컨텍스트 전파용 바이트코드를 심으려면 별도 우회 경로가 필요하다. 실제 Pinpoint 소스코드(`LambdaTransformBootloader`, `InnerClassLambdaMetafactoryTransformer`, `LambdaClassJava16`)는 다음 순서로 람다 바이트코드를 가로챈다.

```mermaid
flowchart TD
    A["애플리케이션 람다 실행"] --> B["InnerClassLambdaMetafactory.generateInnerClass()"]
    B -->|"retransformClasses로 바이트코드 치환됨"| C["MethodHandlesLookupDelegatorJava16.defineHiddenClass()"]
    C --> D["DefaultLambdaBytecodeHandler.handleLambdaBytecode()"]
    D -->|"module, loader, className=null, data 전달"| E["ClassFileTransformerModuleHandler.transform()"]
```

위 도식은 Java 16 이상에서 Pinpoint가 람다 바이트코드를 가로채는 전체 흐름을 보여준다. 핵심 지점은 `DefaultLambdaBytecodeHandler.handleLambdaBytecode()`다. 이 메서드는 `hostClass`로부터 `module`, `classLoader`, `protectionDomain`을 꺼낸 뒤 `classFileTransformer.transform(...)`을 호출하면서 세 번째 인자 `className`에 `null`을 넘긴다.

```java
// DefaultLambdaBytecodeHandler.java
@Override
public byte[] handleLambdaBytecode(Class<?> hostClass, byte[] data, Object[] cpPatches) {
    if (hostClass != null && data != null) {
        try {
            final ClassLoader classLoader = hostClass.getClassLoader();
            final Object module = javaModuleFactory.getModule(hostClass);
            final ProtectionDomain protectionDomain = hostClass.getProtectionDomain();
            final byte[] transform = classFileTransformer.transform(
                    module, classLoader, null, null, protectionDomain, data);
            if (transform != null) {
                return transform;
            }
        } catch (Exception e) {
            Logger logger = LogManager.getLogger(this.getClass());
            logger.warn("lambda transform fail Caused by:{}", e.getMessage(), e);
        }
    }
    return data;
}
```

람다 변환 과정에서 예외가 나더라도 `catch (Exception e)`가 경고 로그만 남기고 **변환 전 원본 `data`를 그대로 반환**한다. 애플리케이션 입장에서는 람다가 멀쩡히 정의되고 실행되지만, Pinpoint 스레드 플러그인이 주입하려던 비동기 컨텍스트 전파 코드는 통째로 빠지게 된다.

---

## 왜 Named 모듈에서만 실패했는가

`className`이 `null`로 넘어오는데도 일반 스프링 부트나 클래스패스 기반 애플리케이션에서는 오랫동안 문제가 드러나지 않았다. 이유는 `ClassFileTransformerModuleHandler.transform()`의 초반 가드 조건에 있다.

```java
// ClassFileTransformerModuleHandler.java (PR #10396 이전)
final byte[] transform = delegate.transform(loader, className, classBeingRedefined, protectionDomain, classfileBuffer);
if (transformedModuleObject == null) {
    return transform;
}
if (transform != null && transform != classfileBuffer) {
    if (!javaModuleFactory.isNamedModule(transformedModuleObject)) {
        return transform;
    }

    // bootstrap-core permission
    final JavaModule transformedModule = javaModuleFactory.wrapFromModule(transformedModuleObject);
    addModulePermission(transformedModule, className, bootstrapModule);
    ...
}
```

클래스패스에서 로딩된 클래스는 JPMS의 Unnamed 모듈에 속한다. Unnamed 모듈은 다른 모든 모듈을 읽을 수 있고 자신의 패키지도 열려 있으므로 `isNamedModule(transformedModuleObject)`가 `false`를 반환하고 즉시 변환된 바이트코드를 돌려준다. `addModulePermission` 자체가 호출되지 않는다.

반면 `module-info.java`를 가진 **Named 모듈** 안의 클래스가 람다를 생성하면 상황이 달라진다.

1. `hostClass.getModule()`은 Named 모듈이고, 이 모듈 안에서 정의되는 Hidden Class도 같은 Named 모듈에 소속된다.
2. 바이트코드가 변환된 람다는 Pinpoint의 `bootstrap-core` 모듈과 플러그인 Unnamed 모듈의 인터셉터·접근자 클래스를 참조하게 된다.
3. Named 모듈은 기본적으로 자신이 `requires`하지 않은 모듈이나 Unnamed 모듈을 읽지 못한다. 따라서 에이전트는 [`Instrumentation.redefineModule`](https://docs.oracle.com/en/java/javase/21/docs/api/java.instrument/java/lang/instrument/Instrumentation.html)을 감싼 `Java9Module.addReads()`와 `addExports()`를 호출해 런타임 모듈 권한을 열어 주어야 한다.
4. 문제는 `addModulePermission` 내부의 `getPackageName(className)` 호출이었다.

```java
// ClassFileTransformerModuleHandler.java
private void addModulePermission(JavaModule transformedModule, String className, JavaModule targetModule) {
    if (!transformedModule.canRead(targetModule)) {
        transformedModule.addReads(targetModule);
    }

    final String packageName = getPackageName(className);
    if (packageName != null) {
        if (!transformedModule.isExported(packageName, targetModule)) {
            transformedModule.addExports(packageName, targetModule);
        }
    }
}

private String getPackageName(String className) {
    final String packageName = ClassUtils.getPackageName(className, '/', null);
    if (packageName == null) {
        return null;
    }
    return PackageUtils.getPackageNameFromInternalName(className);
}
```

`ClassUtils.getPackageName(String fqcn, char packageSeparator, String defaultValue)`의 첫 줄은 `Objects.requireNonNull(fqcn, "fqcn")`이다. `className`이 `null`로 들어오면 `addReads` 직후 `getPackageName(null)` 단계에서 곧바로 `NullPointerException: fqcn`이 발생한다. 예외는 `DefaultLambdaBytecodeHandler`의 `catch` 블록에 잡혀 원본 람다 바이트코드가 반환되고, 결과적으로 Named 모듈 내부 람다의 비동기 추적만 조용히 사라졌다.

---

## PR #10396이 고친 것과 코드에 남은 구분자 함정

[PR #10396](https://github.com/pinpoint-apm/pinpoint/pull/10396)(커밋 [`c872b29e58`](https://github.com/pinpoint-apm/pinpoint/commit/c872b29e585a631c6ec6ff7e0bb6864a544fb12e))은 `className`이 `null`일 때 바이트코드 버퍼에서 클래스 이름을 복구하는 `ensureClassName`을 추가했다. 이틀 뒤 후속 정리 커밋 [`333212def9`](https://github.com/pinpoint-apm/pinpoint/commit/333212def95da2fd95cab0d6823c861c68c47fd0)에서는 `SimpleClassMetadataReader` 대신 `ClassReaderWrapper`를 직접 호출하도록 다듬었다.

```java
// ClassFileTransformerModuleHandler.java (커밋 333212def9 이후)
private static String ensureClassName(String className, byte[] classfileBuffer) {
    if (className != null) {
        return className;
    }
    return readClassName(classfileBuffer);
}

private static String readClassName(byte[] classfileBuffer) {
    String className = new ClassReaderWrapper(classfileBuffer).getClassInternalName();
    return JavaAssistUtils.jvmNameToJavaName(className);
}
```

이 수정으로 `NullPointerException: fqcn`은 사라졌다. 그러나 `readClassName`과 바로 아래의 `getPackageName`을 나란히 놓고 보면 의외의 불일치가 보인다.

- `ClassReaderWrapper.getClassInternalName()`은 ASM `ClassReader.getClassName()`을 그대로 반환하므로 `/` 구분자 기반 JVM 내부 이름(예: `demo/internal/InternalWorker`)이다.
- 그런데 `readClassName`은 여기에 `JavaAssistUtils.jvmNameToJavaName(className)`을 적용해 `.` 구분자 이름(예: `demo.internal.InternalWorker`)으로 바꾼다. (PR #10396 초기 구현의 `DefaultSimpleClassMetadata.getClassName()` 역시 내부적으로 같은 `jvmNameToJavaName`을 호출했다.)
- 반면 `getPackageName(className)`은 `ClassUtils.getPackageName(className, '/', null)`을 호출해 `'/'` 구분자를 찾는다.

```mermaid
flowchart TD
    A["classfileBuffer (className == null 경로)"] --> B["ClassReaderWrapper.getClassInternalName()"]
    B -->|"demo/internal/InternalWorker ('/' 구분자)"| C["JavaAssistUtils.jvmNameToJavaName()"]
    C -->|"demo.internal.InternalWorker ('.' 구분자)"| D["addModulePermission()"]
    D --> E["transformedModule.addReads(targetModule) 실행"]
    D --> F["getPackageName('demo.internal.InternalWorker')"]
    F --> G["ClassUtils.getPackageName(..., '/', null)"]
    G -->|"lastIndexOf('/') == -1 -> null 반환"| H["addExports(...) 조용히 건너뜀"]
```

위 도식처럼 `className`이 `null`에서 복구된 경우, `addReads`는 정상 실행되지만 `getPackageName`은 항상 `null`을 반환해 `addExports` 분기가 실행되지 않는다.

이 불일치가 PR #10396의 검증 과정에서 바로 드러나지 않았던 이유도 저장소 코드에서 그대로 확인된다.

1. 함께 추가된 단위 테스트 `ClassFileTransformerModuleHandlerTest.shouldEnsureClassName()`은 `verify(transformedModule, atLeast(1)).addReads(any())`만 검증했고 `addExports` 호출 여부는 단언하지 않았다.
2. 함께 추가된 테스트 모듈 `closed-module-testlib`의 `module-info.java`에는 이미 `exports com.navercorp.pinpointdemo;`가 선언되어 있어, `addExports`가 건너뛰어져도 테스트 패키지는 애초에 외부로 공개된 상태였다.

즉, 변환된 람다가 `bootstrap-core`나 플러그인 클래스를 호출하는 방향(`addReads`)은 PR #10396으로 복구되었지만, 반대로 플러그인 Unnamed 모듈이나 리플렉션 경로가 **비공개(non-exported) 패키지의 타입에 접근해야 하는 방향(`addExports`)** 은 `className == null` 경로에서 열리지 않는다.

---

## OpenJDK 21 실측 검증

코드 해석에 그치지 않고, 실제 OpenJDK 21(`21.0.9`) 환경에서 Named 모듈(`demo.closed`)과 Java Agent(`-javaagent`), 그리고 `MethodHandles.Lookup.defineHiddenClass`를 직접 컴파일·실행해 위 동작을 확인했다.

실험용 Named 모듈 `demo.closed`는 공개 패키지 `demo.exported`만 `exports`하고, 내부 패키지 `demo.internal`은 `exports`하지 않도록 구성했다.

```java
module demo.closed {
    exports demo.exported;
}
```

Unnamed 모듈에 속한 실행기(`runner.VerifyAll`)가 `-javaagent`로 등록된 `ProbeAgent`와 함께 `demo.closed`의 람다와 Hidden Class를 생성한 뒤, Pinpoint `ClassUtils.getPackageName` 및 `PackageUtils.getPackageNameFromInternalName`과 동일한 로직을 세 경로(Path A, B, C)로 실행했다.

### 1. Hidden Class 생성과 `ClassFileTransformer` 호출 여부

실제 실행 로그에서 확인된 사실은 다음과 같다.

```
=== Environment ===
java.version=21.0.9
runner.module.isNamed=false

=== Experiment 1: Hidden Class & ClassFileTransformer ===
lambdaClass.getName()=demo.exported.ExportedService$$Lambda/0x000000a00100b000
lambdaClass.isHidden()=true
lambdaClass.getModule()=demo.closed (isNamed=true)
hiddenClass.getName()=demo.internal.InternalWorker/0x000000a00100c000
hiddenClass.isHidden()=true
hiddenClass.getModule()=demo.closed (isNamed=true)
ClassFileTransformer observed demo/* callbacks:
  - module=demo.closed, isNamed=true, className=demo/exported/ExportedService
  - module=demo.closed, isNamed=true, className=demo/internal/InternalWorker
```

- 람다 클래스(`ExportedService$$Lambda/0x...`)와 `defineHiddenClass`로 만든 클래스(`InternalWorker/0x...`) 모두 `isHidden() == true`이며 호스트 클래스와 같은 Named 모듈(`demo.closed`)에 속한다.
- 에이전트가 등록한 표준 `ClassFileTransformer`는 일반 클래스 두 개(`demo/exported/ExportedService`, `demo/internal/InternalWorker`)만 `/` 구분자 내부 이름으로 수신했고, 람다와 Hidden Class에 대해서는 콜백을 한 번도 받지 못했다.

### 2. 세 가지 `className` 처리 경로의 JPMS 권한 비교

동일한 `InternalWorker.class` 바이트코드(`demo/internal/InternalWorker`)를 대상으로 세 경로를 비교한 결과는 아래와 같다.

| 비교 경로 | `getPackageName` 입력값 | `canRead(unnamed)` | `getPackageName` 결과 | `isExported("demo.internal", unnamed)` | Unnamed 모듈에서 `InternalWorker.ping()` 호출 |
| --- | --- | --- | --- | --- | --- |
| 초기 상태 | - | `false` | - | `false` | - |
| Path A (PR #10396 이전) | `null` | 예외로 중단 | `NullPointerException: fqcn` | `false` | (변환 실패·원본 폴백) |
| Path B (PR #10396 + `333212def9`) | `"demo.internal.InternalWorker"` | `true` (`addReads` 실행) | `null` (`/` 없음) | `false` (`addExports` 건너뜀) | `IllegalAccessException` |
| Path C (JVM 내부 이름 `/` 유지) | `"demo/internal/InternalWorker"` | `true` | `"demo.internal"` | `true` (`addExports` 실행) | 성공 (`"pong-from-internal"`) |

Path B에서 Unnamed 모듈이 `demo.internal.InternalWorker.ping()`을 호출했을 때 JVM이 실제로 던진 예외는 다음과 같다.

```
java.lang.IllegalAccessException: class runner.VerifyAll cannot access class demo.internal.InternalWorker
  (in module demo.closed) because module demo.closed does not export demo.internal to unnamed module @736e9adb
```

반면 `readClassName`에서 `JavaAssistUtils.jvmNameToJavaName` 변환을 생략하고 JVM 내부 이름(`demo/internal/InternalWorker`)을 그대로 `getPackageName`에 넘긴 Path C에서는 `getPackageName`이 `"demo.internal"`을 반환했고, `Instrumentation.redefineModule`의 `extraExports`가 적용된 뒤 같은 호출이 `"pong-from-internal"`을 정상 반환했다.

---

## 정리

이슈 #10358은 단순히 `null` 체크 하나가 빠진 버그라기보다, JVM의 두 기능이 맞물리는 경계에서 드러난 문제였다.

1. **Hidden Class 우회 경로의 인자 계약**: Java 16+ 람다는 표준 `ClassFileTransformer`를 거치지 않아 에이전트가 직접 `transform`을 호출한다. 이때 표준 호출자가 보장하던 `className`(non-null, `/` 구분자 JVM 내부 이름) 계약이 깨질 수 있으므로, 우회 호출부나 수신부 모두 동일한 이름 형식을 지켜야 한다.
2. **예외 폴백이 만드는 조용한 계측 누락**: 에이전트는 대상 애플리케이션을 죽이지 않기 위해 바이트코드 변환 실패 시 원본 바이트코드로 폴백한다. 안전장치로는 옳지만, Named 모듈처럼 특정 조건에서만 터지는 예외는 경고 로그를 보지 않으면 추적 누락으로만 보이기 쉽다.
3. **권한 테스트는 방향별로 확인해야 한다**: JPMS에서 `addReads`(대상 모듈 → 에이전트/플러그인 읽기)와 `addExports`(대상 모듈의 비공개 패키지 → 에이전트/플러그인 공개)는 서로 다른 방향의 권한이다. `ensureClassName`이 `.` 구분자 이름을 돌려주면 `addReads`만 통과하고 `addExports`는 `null`로 무시되므로, 단위 테스트에서도 `addExports` 호출 여부와 비공개 패키지 접근 시나리오를 함께 검증하는 편이 안전하다.

이 글의 모든 동작 확인은 Pinpoint 공개 저장소 소스코드와 OpenJDK 21.0.9 환경의 독립 재현 코드를 기준으로 수행했으며, 실제 운영 트래픽에서의 Pinpoint Agent 전체 기동 계측은 검증 범위에 포함하지 않았다.
