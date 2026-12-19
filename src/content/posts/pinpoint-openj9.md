---
title: "OpenJ9에서만 사라진 pick_first를 쫓아가며"
description: "JDK 11 HotSpot에서는 정상 동작하던 Pinpoint Agent가 OpenJ9에서만 gRPC 로드밸런서 정책을 못 찾은 원인과, ModuleLayer 전환 뒤 발생한 중복 등록 해결 과정을 정리한다."
topic: "Pinpoint APM · Java"
date: 2026-12-19T17:20:05+09:00
category: "기술"
---

```text
java.lang.IllegalStateException: Could not find policy 'pick_first'.
```

[Pinpoint 이슈 #8890](https://github.com/pinpoint-apm/pinpoint/issues/8890)은 Spring Boot 애플리케이션에 Pinpoint Agent 2.3.1을 붙여 기동할 때 gRPC 기본 로드밸런싱 정책인 `pick_first`를 찾지 못해 실패하는 문제였다. 같은 JDK 11 환경인데도 HotSpot에서는 정상 동작하고 Eclipse OpenJ9(0.30.1 계열)에서만 실패했다.

원인은 OpenJDK와 OpenJ9의 내부 API(`Modules.defineModule`) 구현 한 줄 차이에서 시작되었으며, 표준 `ModuleLayer` API로 전환한 뒤 뒤늦게 드러난 서비스 중복 등록 문제까지 세 차례의 PR을 거쳐 해결되었다.

## 최소 재현과 `ServiceLoader` 빈 결과 확인

Spring Boot를 제외하고 최소 서버에 Pinpoint Agent만 `-javaagent`로 붙여 실행해도 OpenJ9에서 동일한 `Could not find policy 'pick_first'` 예외가 재현되었다. 애플리케이션이나 프레임워크 클래스로더가 아니라 Agent 초기화와 모듈 구성 경로의 문제였다.

gRPC의 `LoadBalancerRegistry`는 `java.util.ServiceLoader`로 `META-INF/services/io.grpc.LoadBalancerProvider`에 선언된 구현체를 조회한다. 에이전트 JAR 내부에는 해당 리소스 파일과 `pick_first` 구현 클래스가 정상적으로 존재하지만, 실행 시 디버거로 확인하면 HotSpot에서는 구현체 목록이 반환되는 반면 OpenJ9에서는 `ServiceLoader`가 빈 결과를 반환했다.

## named module이 클래스패스 폴백을 차단하는 구조

같은 JAR에서 `META-INF/services`조차 읽히지 않는 이유는 [JDK 11 `ServiceLoader` 명세](https://docs.oracle.com/en/java/javase/11/docs/api/java.base/java/util/ServiceLoader.html)와 구현에 있다(Java 9 이후 `ServiceLoader`의 탐색 구조는 [Java 9+ ServiceLoader 정리 글](/posts/java9-service-loader/)에 별도로 정리되어 있다).

`ServiceLoader.load(Class, ClassLoader)`는 두 단계로 구현체를 탐색한다. 먼저 모듈 시스템의 서비스 카탈로그를 조회하는 `ModuleServicesLookupIterator`가 실행되고, 이어서 클래스패스의 `META-INF/services/` 리소스를 읽는 `LazyClassPathLookupIterator`가 실행된다.

OpenJDK 11u(11.0.14.1+1 계열) [`ServiceLoader.java` 1225행](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/java/util/ServiceLoader.java#L1225)을 보면 2단계 클래스패스 탐색에서 로드된 클래스가 named module 소속이면 무시한다. Pinpoint Agent는 여러 에이전트 JAR의 패키지와 서비스 정보를 모아 `pinpoint.agent`라는 named module로 정의하므로, 내부의 `LoadBalancerProvider` 구현체는 모두 named module에 속한다. 따라서 1단계 모듈 탐색에서 찾지 못하면 2단계 `META-INF/services` 폴백은 동작하지 않는다. 결국 HotSpot과 OpenJ9의 차이는 1단계가 참조하는 `ServiceCatalog`에 있었다.

## `Modules.defineModule` 내부 구현 차이: `null` 대 `bootLayer`

당시 Pinpoint Agent는 Java 9 이상에서 모듈을 동적 정의할 때 공개 API 대신 JDK 내부 API인 `jdk.internal.module.Modules.defineModule`을 호출했다. 이 메서드의 내부 구현은 두 JVM에서 한 줄이 다르다.

- OpenJDK 11.0.14.1+1 [`System.java#L2148-L2152`](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/java/lang/System.java#L2148-L2152):
  `new Module(null, loader, descriptor, uri)` — 생성된 `Module`의 `layer`가 `null`이다.
- Eclipse OpenJ9 0.30.1 [`Access.java#L301-L303`](https://github.com/eclipse-openj9/openj9/blob/9dccbe076db9055f4020bae78513f52c02572ba4/jcl/src/java.base/share/classes/java/lang/Access.java#L301-L303):
  `new Module(System.bootLayer, cl, md, uri)` — 생성된 `Module`의 `layer`가 `System.bootLayer`다.

이 차이가 Pinpoint [`ModuleSupport`](https://github.com/pinpoint-apm/pinpoint/blob/b69d23517222fbb4848fce59e63dcc2c04e97d96/bootstraps/bootstrap-java9/src/main/java/com/navercorp/pinpoint/bootstrap/java9/module/ModuleSupport.java#L217-L225)에서 `addProvides`로 서비스 구현체를 등록할 때 분기를 만든다. OpenJDK [`Modules.java#L137-L159`](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/jdk/internal/module/Modules.java#L137-L159)의 `addProvides`는 모듈의 `layer` 유무에 따라 등록 위치를 나눈다.

- `layer == null`: 해당 모듈을 로드한 `ClassLoader`의 `ServiceCatalog`에 등록한다.
- `layer != null`: 해당 `ModuleLayer`의 `ServiceCatalog`에 등록한다.

조회 측([`ServiceLoader.java#L1025-L1058`](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/java/util/ServiceLoader.java#L1025-L1058))은 인자로 받은 Agent 전용 `ClassLoader`의 자체 `ServiceCatalog`와, `ClassLoaderValue`(CLV)로 그 `ClassLoader`에 역방향 매핑된 `ModuleLayer`들의 `ServiceCatalog`만 탐색한다.

```text
[HotSpot: new Module(null, agentCL, ...)]
  addProvides() -> layer == null -> agentCL의 ServiceCatalog에 기록
  ServiceLoader(agentCL)         -> agentCL의 ServiceCatalog 조회 -> 발견!

[OpenJ9: new Module(System.bootLayer, agentCL, ...)]
  addProvides() -> layer == bootLayer -> bootLayer의 ServiceCatalog에 기록
  ServiceLoader(agentCL)              -> agentCL 카탈로그 + agentCL에 매핑된 layer만 조회
                                      -> agentCL <-> bootLayer 역방향 매핑 없음 -> 미발견!
```

OpenJ9에서는 `pick_first` 구현체가 `System.bootLayer`의 `ServiceCatalog`에 등록되었지만, Agent 전용 `ClassLoader`에는 `bootLayer`로의 역방향 매핑이 없어 `ServiceLoader`가 해당 카탈로그를 조회하지 못했다. 이는 OpenJ9의 `ServiceLoader` 버그가 아니라, 내부 API `Modules.defineModule`에 의존하면서 런타임마다 다른 내부 생성자 인자(`null` 대 `System.bootLayer`)에 노출된 결과였다.

## `ModuleLayer` 공개 API 전환과 서비스 중복 등록 해결

이슈 논의에서는 `bootLayer` 연결 우회안도 검토되었으나, 표준 [`ModuleLayer`](https://docs.oracle.com/en/java/javase/11/docs/api/java.base/java/lang/ModuleLayer.html) API로 모듈을 정식 정의하는 방향으로 세 차례의 PR이 진행되었다.

1. **[PR #8903](https://github.com/pinpoint-apm/pinpoint/pull/8903)** ([변경 내역](https://github.com/pinpoint-apm/pinpoint/pull/8903/files)): `InternalModules.defineModule` 내부에서 `ModuleLayer.boot()`를 부모로 삼고 `SingleModuleFinder`로 Agent 단일 모듈을 해석해 새 `ModuleLayer`를 정의하도록 변경했다. 동시에 `JarFileAnalyzer`가 `Providers`의 서비스 패키지도 `ModuleDescriptor` 패키지 집합에 포함하게 수정했다. `ModuleLayer.defineModules`를 사용하면 새 레이어와 Agent `ClassLoader`의 역방향 매핑이 표준 경로로 생성되므로 HotSpot과 OpenJ9 모두에서 동일하게 조회된다([해결 확인 댓글](https://github.com/pinpoint-apm/pinpoint/issues/8890#issuecomment-1165362454)).
2. **[PR #8976](https://github.com/pinpoint-apm/pinpoint/pull/8976/files)**: `InternalModules.defineModule`을 원래 내부 API 래퍼로 되돌리고, 공개 API 호출을 [`ModuleBuilder`](https://github.com/pinpoint-apm/pinpoint/blob/b69d23517222fbb4848fce59e63dcc2c04e97d96/bootstraps/bootstrap-java9/src/main/java/com/navercorp/pinpoint/bootstrap/java9/module/ModuleBuilder.java#L59-L94)로 이동했다.

```java
// bootstraps/bootstrap-java9/.../ModuleBuilder.java (PR #8976)
ModuleLayer parent = ModuleLayer.boot();

ModuleFinder before = new SingleModuleFinder(moduleDescriptor, uri);
Configuration cf = parent.configuration().resolve(before, ModuleFinder.of(), Set.of(moduleName));

ModuleLayer moduleLayer = ModuleLayer.defineModules(cf, List.of(parent), name -> classLoader).layer();
Optional<Module> oModule = moduleLayer.findModule(moduleName);
```

모듈이 레이어에서 발견되지 않으면 `moduleDescriptor`의 패키지와 서비스 제공자 목록을 로그로 남기고 `IllegalStateException`을 던지도록 진단 정보도 보강했다. 다만 내부 API 제거 범위는 Agent 모듈 정의 경로에 한정되며, `bootstrap-java9-internal`의 `InternalModules.getUnnamedModule()`이나 `loadModule()` 같은 다른 용도의 내부 API 호출까지 전체 제거된 것은 아니다.

3. **[PR #9897](https://github.com/pinpoint-apm/pinpoint/pull/9897/files)** (2.5.x 백포트 [PR #9902](https://github.com/pinpoint-apm/pinpoint/pull/9902/files)): 2.5.0 릴리스 이후([관련 댓글](https://github.com/pinpoint-apm/pinpoint/issues/8890#issuecomment-1278777220)) `ModuleLayer.defineModules` 전환 환경에서 `ServiceLoader`가 같은 서비스 제공자를 두 번씩 반환한다는 [후속 제보](https://github.com/pinpoint-apm/pinpoint/issues/8890#issuecomment-1521243835)가 접수되었다. `ModuleBuilder`가 `ModuleDescriptor.Builder.provides(...)`로 서비스 선언을 채워 `ModuleLayer.defineModules`를 호출하면 레이어 자체가 이미 `ServiceCatalog`에 제공자를 등록한다. 그런데 `ModuleSupport`에 과거 `Modules.defineModule` 시절의 수동 등록 루프(`allowedProviders` 순회 후 `agentModule.addProvides(...)` 호출)가 그대로 남아 중복 등록이 발생하고 있었다.

PR #9897은 이 수동 등록과 `allowedProviders` 목록을 제거했다. 다만 수동 등록 없이 모듈 레이어의 표준 경로로 서비스 클래스를 로드할 때 `ServiceLoader`는 `ClassLoader.findClass(String moduleName, String name)`를 호출하는데, 기존 `Java9ClassLoader`에는 `findResource(moduleName, name)`만 있고 2-인자 `findClass`가 구현되어 있지 않았다. `ModuleSupport`가 모듈 이름에 `classLoader.getName()`을 전달하고 `Java9ClassLoader`에 아래 메서드를 오버라이드해 표준 로딩 경로를 완성했다.

```java
// bootstraps/bootstrap-java9/.../Java9ClassLoader.java (PR #9897)
@Override
protected Class<?> findClass(String moduleName, String name) {
    if (getName().equals(moduleName)) {
        try {
            return this.findClass(name);
        } catch (ClassNotFoundException e) {
            return null;
        }
    }
    return null;
}
```

## 회귀 테스트 시 주의사항

OpenJ9과 HotSpot 양쪽에서 최소 서버와 Pinpoint Agent로 회귀를 검증할 때는 두 가지를 함께 확인해야 한다.

- `pick_first` 로드밸런서 정책을 찾아 gRPC 채널을 정상 생성하는지 확인한다.
- `ServiceLoader`가 반환한 구현체 클래스 이름 목록을 비교할 때 `Set`으로 변환해 중복을 제거하지 말고 원본 리스트 그대로 비교해야 한다. `Set`으로 감싸면 PR #9897이 해결한 중복 반환 회귀가 테스트를 통과해 버린다.

## 정리

OpenJ9에서만 `pick_first`가 사라진 원인은 `Modules.defineModule` 내부 API의 `Module` 생성자 차이(`null` 대 `System.bootLayer`)로 인해 서비스 카탈로그 등록 위치와 `ServiceLoader` 조회 위치가 어긋난 데 있었다.

- 공개 `ModuleLayer.defineModules` API로 Agent 모듈 정의를 옮겨 두 JVM 모두에서 표준 레이어-클래스로더 역방향 매핑을 사용하도록 수정했다(PR #8903, PR #8976).
- 전환 후 남은 수동 `addProvides` 등록을 제거하고 `Java9ClassLoader.findClass(String moduleName, String name)`를 구현해 서비스 중복 반환을 해결했다(PR #9897, PR #9902).
- 내부 API를 공개 표준 API로 바꿀 때는 기존 수동 보완 코드와의 중복 등록 여부 및 원본 리스트 기준 회귀 테스트까지 함께 점검해야 한다.
