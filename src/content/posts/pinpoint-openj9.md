---
title: "OpenJ9에서만 사라진 pick_first를 쫓아가며"
description: "JDK 11 HotSpot에서는 멀쩡하던 Pinpoint Agent가 OpenJ9에서만 gRPC 로드밸런서 정책을 못 찾은 이유와, ModuleLayer 전환 뒤 찾아온 중복 등록의 뒷이야기."
topic: "Pinpoint APM · Java"
date: 2026-12-19T17:20:05+09:00
category: "기술"
---

```text
java.lang.IllegalStateException: Could not find policy 'pick_first'.
```

[Pinpoint 이슈 #8890](https://github.com/pinpoint-apm/pinpoint/issues/8890)에 올라온 예외는 얼핏 보면 단순한 의존성 누락처럼 보인다. Spring Boot 애플리케이션에 Pinpoint Agent 2.3.1을 붙였는데, gRPC가 기본 로드밸런싱 정책인 `pick_first`를 찾지 못해 기동에 실패했다. 이상한 점은 JVM을 바꿀 때 드러났다. 똑같은 JDK 11인데 HotSpot에서는 아무 일 없이 붙고, Eclipse OpenJ9(0.30.1 계열)에서만 `pick_first`가 감쪽같이 사라졌다.

"OpenJ9의 클래스로더가 뭔가 다른가?" 하는 막연한 추측부터 시작했다가, 결국 OpenJDK와 OpenJ9의 `java.base` 소스 한 줄 차이까지 내려가고, 1년 가까이 지난 뒤에야 예상치 못한 후속 버그까지 마주하게 된 이야기다.

## 최소 재현과 빈 ServiceLoader

먼저 Spring Boot부터 떼어 냈다. 핸들러 하나만 달린 최소 서버에 똑같은 Pinpoint Agent를 `-javaagent`로 붙여 띄워 보니, OpenJ9에서는 그대로 `Could not find policy 'pick_first'`가 재현되었다. 애플리케이션 코드나 프레임워크의 클래스로더 계층과는 무관했다. 범인은 Agent 초기화와 모듈을 세우는 경로 안쪽에 있었다.

gRPC의 `LoadBalancerRegistry`는 `java.util.ServiceLoader`를 통해 `META-INF/services/io.grpc.LoadBalancerProvider`에 적힌 구현체를 불러온다. 에이전트 jar 안을 열어 보면 그 파일도, `pick_first` 구현 클래스도 제자리에 있다. 그런데 디버거를 걸어 확인해 보면 HotSpot에서는 구현체 목록이 정상적으로 돌아오고, OpenJ9에서는 `ServiceLoader`가 빈 결과를 돌려주었다.

## named module이 클래스패스 폴백을 닫는 순간

왜 같은 jar에서 `META-INF/services`조차 읽지 못할까. 답은 [JDK 11 `ServiceLoader` 명세](https://docs.oracle.com/en/java/javase/11/docs/api/java.base/java/util/ServiceLoader.html)와 구현에 있다(Java 9 이후 `ServiceLoader`의 탐색 구조 자체는 [Java 9+ ServiceLoader 정리 글](/posts/java9-service-loader/)에서도 따로 다룬 바 있다).

`ServiceLoader.load(Class, ClassLoader)`는 두 단계로 서비스 구현체를 찾는다. 먼저 모듈 시스템의 서비스 카탈로그를 훑는 `ModuleServicesLookupIterator`가 돌고, 그다음 클래스패스의 `META-INF/services/` 리소스를 읽는 `LazyClassPathLookupIterator`가 뒤따른다.

그런데 OpenJDK 11u(11.0.14.1+1 계열) [`ServiceLoader.java` 1225행](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/java/util/ServiceLoader.java#L1225)을 보면, 2단계 클래스패스 탐색 중에 로드된 클래스가 **named module** 소속이면 아예 건너뛰어 버린다.

Pinpoint Agent는 여러 에이전트 jar에서 패키지와 서비스 정보를 긁어모아 `pinpoint.agent`라는 이름의 named module로 묶어 올린다. 그 순간부터 Agent 안의 `LoadBalancerProvider` 구현체들은 모두 named module 소속이 된다. 1단계 모듈 탐색에서 놓치면 2단계 `META-INF/services` 폴백은 애초에 열리지 않는다. 결국 HotSpot과 OpenJ9의 승부는 1단계 모듈 탐색이 참조하는 `ServiceCatalog` 안에서 갈렸다.

## null과 bootLayer, 내부 API 한 줄의 갈림길

당시 Pinpoint Agent는 Java 9 이상에서 모듈을 동적으로 정의할 때 공개 API 대신 JDK 내부 API인 `jdk.internal.module.Modules.defineModule`을 호출하고 있었다. 이 메서드 안쪽 구현을 두 런타임에서 나란히 펼쳐 보면 단 한 줄이 다르다.

- OpenJDK 11.0.14.1+1 [`System.java#L2148-L2152`](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/java/lang/System.java#L2148-L2152):
  `new Module(null, loader, descriptor, uri)` → 생성된 `Module`의 `layer`가 `null`이다.
- Eclipse OpenJ9 0.30.1 [`Access.java#L301-L303`](https://github.com/eclipse-openj9/openj9/blob/9dccbe076db9055f4020bae78513f52c02572ba4/jcl/src/java.base/share/classes/java/lang/Access.java#L301-L303):
  `new Module(System.bootLayer, cl, md, uri)` → 생성된 `Module`의 `layer`가 `System.bootLayer`다.

이 한 줄의 차이가 Pinpoint의 [`ModuleSupport`](https://github.com/pinpoint-apm/pinpoint/blob/b69d23517222fbb4848fce59e63dcc2c04e97d96/bootstraps/bootstrap-java9/src/main/java/com/navercorp/pinpoint/bootstrap/java9/module/ModuleSupport.java#L217-L225)가 허용된 서비스 구현체를 `addProvides`로 등록할 때 결정적인 분기를 만든다. OpenJDK [`Modules.java#L137-L159`](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/jdk/internal/module/Modules.java#L137-L159)의 `addProvides`는 모듈에 `layer`가 붙어 있는지에 따라 기록 장소를 갈라 태운다.

- `layer == null`이면 → 그 모듈을 로드한 `ClassLoader`의 `ServiceCatalog`에 등록한다.
- `layer != null`이면 → 그 `ModuleLayer`의 `ServiceCatalog`에 등록한다.

이제 조회 쪽([`ServiceLoader.java#L1025-L1058`](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/java/util/ServiceLoader.java#L1025-L1058))을 따라가면 퍼즐이 딱 맞아떨어진다. `ServiceLoader`는 인자로 받은 Agent 전용 `ClassLoader`의 자체 `ServiceCatalog`를 뒤지고, 거기에 더해 ClassLoaderValue(CLV)로 그 `ClassLoader`에 역방향 매핑된 `ModuleLayer`들의 `ServiceCatalog`를 뒤진다.

```text
[HotSpot: new Module(null, agentCL, ...)]
  addProvides() -> layer == null -> agentCL의 ServiceCatalog에 기록
  ServiceLoader(agentCL)         -> agentCL의 ServiceCatalog 조회 -> 발견!

[OpenJ9: new Module(System.bootLayer, agentCL, ...)]
  addProvides() -> layer == bootLayer -> bootLayer의 ServiceCatalog에 기록
  ServiceLoader(agentCL)              -> agentCL 카탈로그 + agentCL에 매핑된 layer만 조회
                                      -> agentCL <-> bootLayer 역방향 매핑 없음 -> 미발견!
```

OpenJ9에서는 `pick_first` 구현체가 `System.bootLayer`의 서비스 카탈로그에 고이 적혀 있었지만, 정작 Agent 전용 `ClassLoader`에는 `bootLayer`로의 역방향 매핑이 없었으니 `ServiceLoader`가 영원히 그 서랍을 열어 보지 못한 셈이다.

여기서 오해하지 말아야 할 사실이 있다. 이건 OpenJ9의 일반적인 `ServiceLoader` 결함이 아니다. 공개 API가 아닌 내부 API `Modules.defineModule`로 `Module`을 직접 찍어 냈기 때문에, 런타임마다 달랐던 내부 생성자 인자(`null` vs `System.bootLayer`)에 코드가 노출된 결과였다.

## 공개 API로 옮겨 적은 뒤, 1년 만에 드러난 중복

이슈 댓글에서는 한때 `bootLayer`와 연결하는 우회도 논의되었지만, 실제 수정은 표준 [`ModuleLayer`](https://docs.oracle.com/en/java/javase/11/docs/api/java.base/java/lang/ModuleLayer.html)를 정식으로 세우는 쪽으로 방향을 잡았고, 결과적으로 세 차례의 PR을 거치며 정리되었다.

첫 단계인 [PR #8903](https://github.com/pinpoint-apm/pinpoint/pull/8903)([변경 내역](https://github.com/pinpoint-apm/pinpoint/pull/8903/files))에서는 `InternalModules.defineModule` 안쪽에서 `ModuleLayer.boot()`를 부모로 삼고 `SingleModuleFinder`로 Agent 단일 모듈을 해석해 새 `ModuleLayer`를 정의하도록 바꾸었다. 동시에 `JarFileAnalyzer`가 `Providers`의 서비스 패키지도 `ModuleDescriptor` 패키지 집합에 포함하도록 손보았다. `ModuleLayer.defineModules`를 타면 새 레이어와 Agent `ClassLoader` 사이의 역방향 매핑이 표준 경로대로 맺어지므로, HotSpot이든 OpenJ9이든 같은 카탈로그를 보게 된다([해결 확인 댓글](https://github.com/pinpoint-apm/pinpoint/issues/8890#issuecomment-1165362454)).

두 번째 단계인 [PR #8976](https://github.com/pinpoint-apm/pinpoint/pull/8976/files)에서는 아예 `InternalModules.defineModule`을 원래 내부 API 래퍼로 되돌리고, 공개 API 호출을 [`ModuleBuilder`](https://github.com/pinpoint-apm/pinpoint/blob/b69d23517222fbb4848fce59e63dcc2c04e97d96/bootstraps/bootstrap-java9/src/main/java/com/navercorp/pinpoint/bootstrap/java9/module/ModuleBuilder.java#L59-L94) 안으로 끌어올렸다.

```java
// bootstraps/bootstrap-java9/.../ModuleBuilder.java (PR #8976)
ModuleLayer parent = ModuleLayer.boot();

ModuleFinder before = new SingleModuleFinder(moduleDescriptor, uri);
Configuration cf = parent.configuration().resolve(before, ModuleFinder.of(), Set.of(moduleName));

ModuleLayer moduleLayer = ModuleLayer.defineModules(cf, List.of(parent), name -> classLoader).layer();
Optional<Module> oModule = moduleLayer.findModule(moduleName);
```

모듈이 레이어에서 발견되지 않으면 `moduleDescriptor`의 패키지 목록과 서비스 제공자 목록을 로그에 남긴 뒤 `IllegalStateException`으로 실패하도록 진단 정보도 보강했다. 다만 내부 API 제거 범위는 어디까지나 **Agent 모듈을 정의하는 이 경로에 한정**된다는 점은 분명히 해 두어야 한다. `bootstrap-java9-internal`의 `InternalModules.getUnnamedModule()`이나 `loadModule()`처럼 다른 용도의 내부 API 호출까지 Pinpoint 전체에서 한꺼번에 사라진 것은 아니다.

2.5.0 릴리스와 함께 [이슈도 일단락된 것처럼 보였다](https://github.com/pinpoint-apm/pinpoint/issues/8890#issuecomment-1278777220). 반전은 그 뒤에 찾아왔다. `ModuleLayer.defineModules`로 넘어온 환경에서 `ServiceLoader`가 **같은 서비스 제공자를 두 번씩 반환한다**는 [후속 제보](https://github.com/pinpoint-apm/pinpoint/issues/8890#issuecomment-1521243835)가 올라온 것이다.

원인을 열어 보니 꽤 허탈할 만큼 명쾌했다. `ModuleBuilder`가 `ModuleDescriptor.Builder.provides(...)`로 서비스 선언을 채워 `ModuleLayer.defineModules`를 호출하면, 표준 모듈 레이어 자체가 이미 그 제공자들을 레이어의 `ServiceCatalog`에 올려 둔다. 그런데 `ModuleSupport` 안에는 과거 `Modules.defineModule` 시절에 쓰던 수동 등록 코드(`allowedProviders` 목록을 순회하며 `agentModule.addProvides(...)`를 호출하던 루프)가 그대로 남아 있었다. 레이어가 한 번 등록하고, `ModuleSupport`가 같은 레이어에 또 한 번 얹은 셈이다.

[PR #9897](https://github.com/pinpoint-apm/pinpoint/pull/9897/files)(및 2.5.x 백포트 [PR #9902](https://github.com/pinpoint-apm/pinpoint/pull/9902/files))에서 이 수동 등록과 `allowedProviders` 목록을 완전히 덜어 냈다. 이때 마지막 조각 하나가 더 필요했다. 수동 등록 없이 모듈 레이어의 표준 경로로 서비스 구현체를 로딩할 때 `ServiceLoader`는 `ClassLoader.findClass(String moduleName, String name)`를 호출한다. 기존 `Java9ClassLoader`에는 리소스용 `findResource(moduleName, name)`만 있고 클래스용 2-인자 `findClass`가 구현되어 있지 않았다. 그래서 `ModuleSupport`가 모듈 이름에 `classLoader.getName()`을 넘기고, `Java9ClassLoader`에 아래 오버라이드를 추가해 비로소 표준 경로만으로 깔끔하게 닫혔다.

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

## Set으로 덮기 전에 리스트로 확인해야 할 것

이 사건이 남긴 가장 실용적인 교훈은 회귀 테스트를 짜는 방식에 있다. OpenJ9과 HotSpot 양쪽 런타임에 똑같은 최소 서버와 Pinpoint Agent를 올려 검증할 때, 확인해야 할 조건은 두 가지다.

첫째는 물론 `pick_first` 로드밸런서 정책을 찾아 gRPC 채널을 정상 생성할 수 있는지다. 둘째가 놓치기 쉬운 대목이다. `ServiceLoader`로 발견된 구현체 클래스 이름 목록을 두 런타임에서 비교할 때, **절대 `Set`으로 변환해 중복을 지운 뒤 비교하지 말고 원본 리스트 상태 그대로 비교해야 한다.** `Set`으로 감싸는 순간 PR #9897이 잡아낸 중복 반환 회귀는 테스트를 유유히 통과해 버린다.

내부 API 한 줄의 차이에서 시작한 추적이 공개 `ModuleLayer` API 전환을 거쳐, 과거의 임시 방편을 걷어 내고 `Java9ClassLoader`의 빠진 메서드까지 채우는 데 꼬박 세 번의 PR이 들었다. 런타임 내부 구현에 기대고 있던 코드를 표준 명세 위로 올려놓을 때는, 새로 붙인 표준 경로와 예전에 남겨 둔 수동 보완 코드가 서로 겹치지 않는지까지 끝까지 확인해야 진짜 마무리가 된다.
