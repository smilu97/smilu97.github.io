---
title: 같은 JDK 11인데 왜 OpenJ9에서만 Pinpoint Agent가 실행되지 않았을까?
description: gRPC의 pick_first 오류를 따라가다가 Pinpoint Agent가 모듈을 만드는 코드를 고치게 된 이야기입니다.
topic: Pinpoint APM · Java
date: 2026-12-19T17:20:05+09:00
---

~~~plaintext
java.lang.IllegalStateException: Could not find policy 'pick_first'.
~~~

[이슈 #8890](https://github.com/pinpoint-apm/pinpoint/issues/8890)에 올라온 로그의 일부다. 뒤에는 `LoadBalancerRegistry`에 구현체를 등록했는지, 아니면 jar 안의 `META-INF/services/io.grpc.LoadBalancerProvider`에 구현체가 명시되어 있는지 확인하라는 친절한 설명까지 붙어 있었다.

그런데 제보해 주신 분은 이걸 고치는 방법도 같이 알려 주셨다. OpenJ9을 쓰다가 HotSpot으로 바꾸면 된다고 한다. 둘 다 JDK 11이다.

## 애플리케이션을 어디까지 줄일 수 있을까

제보에 등장하는 것은 Spring Boot 애플리케이션이고, 사용한 Pinpoint 버전은 2.3.1이었다. 우선 다른 머신에서도 같은 현상이 발생하는지 확인했다. 그리고 핸들러가 딱 하나 있는 서버를 만들어서 여기에 Agent를 붙여 봤다. 이걸로도 재현이 됐다. 적어도 제보해 주신 분이 어떤 애플리케이션을 작성하셨는지 알아야만 풀 수 있는 문제는 아니었다.

두 환경에서 디버거로 따라가다 보니 꽤 앞쪽에서 이미 결과가 달랐다. `ServiceLoader`를 통해 서비스 구현체들을 조회한 결과가 OpenJ9에서만 비어 있었다. `pick_first`라는 이름으로 아무리 찾아봐야 나올 리가 없다.

이때부터 궁금해진 건 **어떻게 하면 jar를 그대로 두고도 ServiceLoader가 아무것도 못 찾게 할 수 있을까**였다. 일단 Agent가 초기화 과정에서 뭔가를 잘못 건드렸을 것 같았다. 그게 뭔지는 몰랐다.

## 파일이 있어도 구현체를 못 찾는 경우

예전에 [Java9 Service Loader](/posts/java9-service-loader/)라는 글에 jar 세 개로 예시를 만들어 정리해 둔 내용이 있다. 그 글 맨 마지막에, 파일에서 찾은 구현체가 이름 있는 모듈(named module)에 속해 있으면 무시한다는 얘기가 나온다. 그게 이 문제에서 꽤 중요했다.

[Java 11의 ServiceLoader 문서](https://docs.oracle.com/en/java/javase/11/docs/api/java.base/java/util/ServiceLoader.html)에서 `load(Class, ClassLoader)` 부분을 보면 모듈에서 먼저 구현체를 찾고, 그다음에 클래스 경로를 뒤진다. [두 번째 경로의 코드](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/java/util/ServiceLoader.java#L1225)를 보면 설정 파일에 적혀 있는 클래스를 읽어 놓고도 이름 있는 모듈의 클래스라면 건너뛴다.

Pinpoint는 Agent가 사용하는 여러 jar에서 패키지와 서비스 정보를 읽어 `pinpoint.agent`라는 모듈 하나를 만들고 있었다. 그러니까 여기서 모듈 쪽 탐색에 실패해 버리면, 친절하게 에러 메시지에서 알려 준 파일이 있어도 두 번째 기회가 없다.

## 모듈에게 물어본 것과 클래스 로더에게 물어본 것

당시 Agent가 사용하던 `jdk.internal.module.Modules.defineModule`을 따라가면 JDK 내부 구현으로 넘어간다. 제보에 나온 OpenJ9 버전과 같은 계열의 OpenJDK 11 소스를 놓고 보면 모듈 생성자의 첫 번째 인자가 다르다.

~~~java
// OpenJDK 11.0.14.1+1, System.java
return new Module(null, loader, descriptor, uri);

// OpenJ9 0.30.1, Access.java
return new Module(System.bootLayer, cl, md, uri);
~~~

[OpenJDK의 System.java](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/java/lang/System.java#L2148-L2152)와 [OpenJ9의 Access.java](https://github.com/eclipse-openj9/openj9/blob/9dccbe076db9055f4020bae78513f52c02572ba4/jcl/src/java.base/share/classes/java/lang/Access.java#L301-L303)에서 가져왔다. 이 인자가 모듈이 속한 `ModuleLayer`다.

왜 하필 이게 문제가 될까? 당시에는 Agent가 허용한 구현체를 [따로 등록하는 코드](https://github.com/pinpoint-apm/pinpoint/blob/b69d23517222fbb4848fce59e63dcc2c04e97d96/bootstraps/bootstrap-java9/src/main/java/com/navercorp/pinpoint/bootstrap/java9/module/ModuleSupport.java#L217-L225)도 있었다. [OpenJDK 11의 등록 코드](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/jdk/internal/module/Modules.java#L137-L159)를 Agent 전용 클래스 로더의 경우로 좁혀 읽으면 다음과 같다.

- 레이어가 없으면 클래스 로더의 서비스 목록에 등록한다.
- 레이어가 있으면 그 레이어의 서비스 목록에 등록한다.

[조회하는 쪽](https://github.com/openjdk/jdk11u/blob/b8cdf1ae18bb8301e289b827751a2e0aa9f3f50b/src/java.base/share/classes/java/util/ServiceLoader.java#L1025-L1058)은 클래스 로더에서 출발한다. 로더 자신의 목록을 보고, 그 로더에 연결된 레이어들을 찾아서 목록을 더 가져온다.

여기서 모듈에게 어느 레이어에 속해 있느냐고 물었을 때 부트 레이어라고 답하는 것과, 거꾸로 Agent 클래스 로더에서 출발했을 때 그 레이어를 찾을 수 있는 것은 별개의 문제다. 모듈을 하나 직접 생성했다고 해서 반대 방향의 연결까지 만들어지는 건 아니다. 당시에는 이 차이 때문에 등록해 놓은 구현체를 찾아가지 못한 것으로 판단했다. OpenJ9에서 일반적인 서비스 로딩이 안 된다는 얘기는 아니다.

## 꼭 내부 API로 만들어야 하나

[첫 PR #8903](https://github.com/pinpoint-apm/pinpoint/pull/8903) 설명을 다시 읽어 보니 Agent 클래스 로더를 부트 레이어에 직접 연결하면 어떨까 하는 얘기가 있다. 그런데 [실제로 병합한 코드](https://github.com/pinpoint-apm/pinpoint/pull/8903/files)는 `InternalModules.defineModule` 안에서 새 레이어를 만든다. 부트 레이어를 부모로 두고, Agent 모듈 하나만 찾을 수 있는 `SingleModuleFinder`를 만들었다.

이렇게 해 놓고 보니 이제 이 코드를 굳이 JDK 내부 API를 호출하기 위한 클래스에 둘 이유가 없었다. [PR #8976](https://github.com/pinpoint-apm/pinpoint/pull/8976/files)에서 내부 API를 감싼 메서드는 원래대로 돌리고 Agent 모듈을 만드는 `ModuleBuilder`가 직접 레이어를 구성하도록 했다. 두 번째 diff에서 첫 번째 수정이 도로 사라져 보이는 이유다.

~~~java
ModuleLayer parent = ModuleLayer.boot();
ModuleFinder before = new SingleModuleFinder(moduleDescriptor, uri);
Configuration cf = parent.configuration()
    .resolve(before, ModuleFinder.of(), Set.of(moduleName));

ModuleLayer moduleLayer = ModuleLayer
    .defineModules(cf, List.of(parent), name -> classLoader)
    .layer();
Optional<Module> oModule = moduleLayer.findModule(moduleName);
~~~

[ModuleBuilder의 해당 부분](https://github.com/pinpoint-apm/pinpoint/blob/b69d23517222fbb4848fce59e63dcc2c04e97d96/bootstraps/bootstrap-java9/src/main/java/com/navercorp/pinpoint/bootstrap/java9/module/ModuleBuilder.java#L59-L94)을 줄바꿈만 조금 바꿔 가져왔다. [ModuleLayer.defineModules](https://docs.oracle.com/en/java/javase/11/docs/api/java.base/java/lang/ModuleLayer.html)에 이미 쓰고 있던 클래스 로더를 지정할 수 있다. 모듈을 못 찾았을 때는 패키지와 서비스 제공자 정보를 로그에 남기고 실패하도록 했다. 이걸로 내부 API를 걷어낸 범위는 Agent 모듈을 정의하는 경로다.

## 하나라도 나오면 해결일까

[당시 이슈에 해결됐다고 남긴 댓글](https://github.com/pinpoint-apm/pinpoint/issues/8890#issuecomment-1165362454)과 [2.5.0에서 해결됐다는 댓글](https://github.com/pinpoint-apm/pinpoint/issues/8890#issuecomment-1278777220)이 있다. 그런데 그 아래 [내가 한참 뒤에 단 댓글](https://github.com/pinpoint-apm/pinpoint/issues/8890#issuecomment-1521243835)을 보면 이번엔 구현체가 중복으로 나온다고 적혀 있다.

레이어를 만들 때 이미 모듈 기술자에 `provides`를 넣었는데, 별도로 구현체를 등록하던 코드가 여전히 남아 있었다. 이듬해 [PR #9897](https://github.com/pinpoint-apm/pinpoint/pull/9897/files)에서 수동 등록을 제거하고 `Java9ClassLoader`에 모듈 이름을 받는 `findClass`를 구현했다. [2.5.x에도 반영했다](https://github.com/pinpoint-apm/pinpoint/pull/9902/files).

지금 이 문제의 회귀 테스트를 만든다면 같은 Agent와 작은 서버를 두 런타임에 붙이고, 우선 `pick_first`로 채널을 만들 수 있는지 볼 것 같다. 그다음에는 발견한 구현체의 클래스 이름을 **중복을 없애기 전에** 비교해 볼 것이다. 미리 Set에 담아 버리면 두 번째 문제는 테스트를 통과한다.

오류는 gRPC에서 났는데, 결국 수정한 곳은 gRPC가 뜨기도 전에 모듈을 만드는 코드였다. 지금도 이 이슈를 기억하는 이유다.
