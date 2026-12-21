---
title: "gRPC 내부 빌더 715줄을 지우고 Channelz로 연결을 추적하기까지"
description: "Pinpoint Collector가 소켓 logId를 얻으려고 유지하던 715줄짜리 PinpointNettyServerBuilder와 수동 소켓 레지스트리를 제거하고, InternalChannelz 온디맨드 조회와 38줄짜리 NettyUtils 브릿지로 전환한 과정을 정리한다."
topic: "Pinpoint APM · gRPC"
date: 2023-11-26T21:00:00+09:00
category: "기술"
work: naver
---

Pinpoint Collector는 수많은 Agent와 장시간 유지되는 gRPC 연결을 처리한다. [Collector 힙을 채운 두 갈래 gRPC 경로](/posts/pinpoint-grpc-memory/)에서 다룬 `ServerFactory` 기반 gRPC 수신 서버들이 운영 중에 어떤 Agent와 연결되어 있는지, 각 소켓의 송수신 프레임과 흐름 제어 상태가 어떤지 확인하기 위해 Collector는 gRPC의 Channelz 데이터를 조회하는 `/channelz` HTTP API를 제공한다.

초기 Channelz 모니터링 구현(커밋 `5d6f5ddb1d`, [#7375](https://github.com/pinpoint-apm/pinpoint/issues/7375))은 원격 IP와 로컬 포트로 특정 소켓의 통계를 찾기 위해 각 연결의 gRPC 내부 식별자(`logId`)를 수집해야 했다. 이 값을 가로채기 위해 `io.grpc.netty.NettyServerBuilder` 전체를 복제한 715줄짜리 `PinpointNettyServerBuilder`를 저장소 안에 두고, 연결이 열리고 닫힐 때마다 별도 맵에 소켓 주소를 수동으로 기록·삭제하는 방식을 택했다.

이 글은 [이슈 #10420](https://github.com/pinpoint-apm/pinpoint/issues/10420)과 [PR #10428](https://github.com/pinpoint-apm/pinpoint/pull/10428)(커밋 `957f1bafb0`)에서 715줄짜리 커스텀 빌더와 수동 소켓 레지스트리를 제거하고 `InternalChannelz` 온디맨드 조회 구조로 전환한 배경, 38줄짜리 `NettyUtils` 브릿지와 서비스 계층 분리 설계, 단위 테스트 구성, 그리고 코드 수준에서 남아 있는 트레이드오프와 한계를 정리한다.

---

## 왜 `io.grpc.netty` 안에 715줄짜리 커스텀 빌더가 필요했는가

gRPC 서버에 클라이언트가 연결되면 `ServerTransportFilter.transportReady(Attributes)` 콜백이 호출된다. 하지만 이 시점에 넘어오는 `Attributes`에는 원격 주소(`Grpc.TRANSPORT_ATTR_REMOTE_ADDR`)와 로컬 주소(`Grpc.TRANSPORT_ATTR_LOCAL_ADDR`)만 들어 있을 뿐, Channelz에서 소켓을 조회할 때 쓰는 `InternalLogId`는 포함되지 않는다.

소켓의 `logId`를 얻으려면 더 안쪽의 내부 리스너인 `ServerListener.transportCreated(ServerTransport)` 단계에서 `transport.getLogId()`를 읽어야 했다. 문제는 gRPC의 접근 제어 경계였다.

- `io.grpc.netty.NettyServerBuilder`는 `public final` 클래스라 상속으로 확장할 수 없다.
- 실제 전송 서버를 생성하는 `NettyServer`와 내부 구성 요소(`Utils`, `ProtocolNegotiator`, `ProtocolNegotiators`)는 모두 `io.grpc.netty` 패키지 프라이빗으로 닫혀 있다.

결국 2020년 초기 구현은 Pinpoint의 `grpc` 모듈 안에 `io.grpc.netty` 패키지를 그대로 열고, `NettyServerBuilder` 소스를 통째로 복사한 `PinpointNettyServerBuilder`를 만들었다. 삭제 직전 기준 715줄에 달하던 이 파일에서 Pinpoint가 실제로 수정한 부분은 `serverListenerDelegator` 필드 선언과 `NettyServer.start(ServerListener)`를 감싸는 익명 클래스 오버라이드 10여 줄뿐이었다.

```java
// grpc/src/main/java/io/grpc/netty/PinpointNettyServerBuilder.java (957f1bafb0 직전)
//-------------------------------- modify pinpoint
private ServerListenerDelegator serverListenerDelegator = new EmptyServerListenerDelegator();

public void serverListenerDelegator(ServerListenerDelegator serverListenerDelegator) {
    this.serverListenerDelegator = Objects.requireNonNull(serverListenerDelegator, "serverListenerDelegator");
}
//-------------------------------- modify pinpoint

@CheckReturnValue
NettyServer buildTransportServers(
        List<? extends ServerStreamTracer.Factory> streamTracerFactories) {
    // ...
    final NettyServer transportServer = new NettyServer(listenAddresses, /* ... */) {
        //-------------------------------- modify pinpoint
        @Override
        public void start(final ServerListener serverListener) throws IOException {
            ServerListener delegate = serverListenerDelegator.wrapServerListener(serverListener);
            super.start(delegate);
        }
        //-------------------------------- modify pinpoint
    };
    return transportServer;
}
```

이 훅을 기점으로 소켓 하나의 `logId`를 저장하기 위해 6단계를 거치는 우회 파이프라인이 동작했다.

1. `ServerFactory.build()`가 `PinpointNettyServerBuilder`에 `LogIdServerListenerDelegator`를 등록한다.
2. 새 연결이 만들어지면 `LogIdServerListenerDelegator`가 `ServerListener.transportCreated(ServerTransport)`를 가로채 `transport.getLogId().getId()`를 꺼내고, 기존 리스너를 `LogIdAttachListener`로 감싼다.
3. `LogIdAttachListener.transportReady(Attributes)`가 `MetadataServerTransportFilter.LOG_ID` 키에 `logId`를 실어 다음 단계로 넘긴다.
4. `MetadataServerTransportFilter`가 호출하는 `TransportMetadataFactory.build()`가 `LOG_ID`를 읽어 `DefaultTransportMetadata`에 담는다.
5. `ChannelzServerTransportFilter`가 `transportReady()`에서 `DefaultChannelzRegistry.addSocket(logId, remoteAddress, localAddress)`를 호출하고, `transportTerminated()`에서 `removeSocket(remoteAddress)`로 제거한다.
6. 조회 시 `ChannelzController`가 `DefaultChannelzRegistry.getSocketLogId(AddressId)`로 `logId` 집합을 꺼낸 뒤 `InternalChannelz.instance().getSocket(logId)`를 직접 호출한다.

![PR #10428 이전의 715줄짜리 커스텀 PinpointNettyServerBuilder 및 수동 이중 소켓 레지스트리 구조와 전환 후 표준 NettyServerBuilder 및 InternalChannelz 온디맨드 조회 구조를 대조한 아키텍처 도식](/images/diagrams/pinpoint-grpc-channelz-arch.webp)

---

## 커스텀 빌더와 수동 레지스트리가 만든 유지보수 부채

단순히 코드 줄 수가 많다는 점이 본질적인 문제는 아니었다. 실제 부담은 세 가지 축에서 반복적으로 드러났다.

### gRPC 버전 업그레이드마다 깨지는 복제 코드

`PinpointNettyServerBuilder`는 gRPC의 비공개 패키지 내부 생성자와 인터페이스를 직접 호출한다. 따라서 gRPC를 업그레이드할 때마다 upstream `NettyServerBuilder`의 변경 사항을 수동으로 대조해 반영해야 했다. 실제 저장소 이력에서도 이 비용이 그대로 확인된다.

- 커밋 `0bbc497a60` (gRPC `1.33.1` → `1.35.0`): `sslContext`와 `protocolNegotiator` 필드가 `ProtocolNegotiator.ServerFactory`와 `ServerCredentials`, `eagAttributes` 구조로 바뀌면서 `PinpointNettyServerBuilder.java`에서만 138줄(`+99/-39`)을 수정해야 했다.
- 커밋 `ead45b8945` ([#7781](https://github.com/pinpoint-apm/pinpoint/issues/7781), gRPC `1.35.0` → `1.36.1`): `ClientTransportServersBuilder.buildClientTransportServers`의 반환 타입이 `List<? extends InternalServer>`에서 단일 `InternalServer`로 바뀌고 `NettyServer` 생성자 시그니처가 변경되면서 다시 44줄을 고쳐야 했다.

빌더 코드를 복제해 둔 탓에 보안 패치나 버그 수정을 위한 단순 마이너 버전 업그레이드조차 내부 구현 병합 작업으로 커졌다.

### 수동 소켓 레지스트리의 상태 동기화 위험

`DefaultChannelzRegistry`는 gRPC 내부가 이미 보유한 소켓 목록을 Collector 쪽에서 이중으로 복제 관리했다. 원격 호스트와 로컬 포트 기준의 `socketMap`(`ConcurrentMap<AddressId, Set<Long>>`, 값으로 `Collections.synchronizedSet` 사용)과 원격 주소 역조회용 `remoteAddressSocketMap` 두 맵을 동기화하며 추가·삭제를 맞췄다.

연결 수명 주기 경계 조건을 하나라도 놓치면 예외나 메모리 누수로 이어졌다. 실제로 커밋 `4adb4bcc31`은 연결이 `transportReady`에 도달하기 전에 종료될 때 `ChannelzServerTransportFilter.transportTerminated(Attributes)`로 `null`이 전달되어 발생하던 NPE를 수정한 패치였다. 기존 `DefaultChannelzRegistryTest`에 `testMemoryleak`, `testMemoryleak2`라는 이름의 테스트가 들어 있었던 것도 맵 잔존 위험을 의식한 결과였다.

### 핵심 전송 메타데이터와 모니터링 기능의 결합

기존 `TransportMetadataFactory.build()`는 `Attributes`에서 `MetadataServerTransportFilter.LOG_ID`를 꺼낸 뒤 값이 없으면 `Status.INTERNAL` 런타임 예외를 던졌다. 운영 진단용 Channelz 추적이 일반 gRPC 연결의 메타데이터 생성 경로에 필수 전제로 묶여 있던 셈이다.

---

## 전환의 핵심: 연결 시점 기록에서 `InternalChannelz` 온디맨드 조회로

전환의 출발점은 단순했다. gRPC의 `InternalChannelz` 싱글턴 자체가 이미 등록된 모든 서버(`getServers`)와 각 서버에 연결된 소켓 목록(`getServerSockets`), 그리고 소켓별 통계(`getSocket`)를 관리하고 있다. 연결이 열리고 닫힐 때마다 핫 패스에 훅을 심어 별도 맵을 유지할 필요가 없었다. 모니터링 API가 호출될 때 `InternalChannelz`에서 직접 목록을 읽어 필터링하면 된다.

커밋 `957f1bafb0`(28개 파일 변경, `+896/-1,252`)은 이 방향에 따라 기존 추적 체인을 통째로 걷어냈다.

- `io.grpc.netty` 패키지에서 `PinpointNettyServerBuilder`(715줄), `ServerListenerDelegator`, `EmptyServerListenerDelegator`, `LogIdServerListenerDelegator`, `LogIdAttachListener`를 모두 삭제했다.
- `ChannelzServerTransportFilter`와 `applicationContext-collector-grpc.xml`의 해당 빈 등록을 제거했다.
- `MetadataServerTransportFilter.LOG_ID`와 `TransportMetadata` / `DefaultTransportMetadata` / `TransportMetadataFactory`의 `logId` 필드를 제거해 연결 메타데이터 경로에서 Channelz 의존을 분리했다.
- `ServerFactory.build()`는 표준 `NettyServerBuilder.forAddress(bindAddress)`를 사용하도록 되돌렸다.
- `ChannelzRegistry`와 `DefaultChannelzRegistry`는 소켓 추적 기능을 모두 비우고, 서버 기동 시 `server instanceof InternalWithLogId`로 얻는 서버 `logId`와 서버 이름(`serverName`) 매핑만 `ConcurrentMap<Long, String>`에 보관하도록 축소했다.

### 38줄짜리 `io.grpc.netty.NettyUtils`의 역할

소켓 목록을 `InternalChannelz`에서 직접 읽을 때 한 가지 실무 문제가 남는다. `channelz.getServerSockets(serverId, ...)`가 반환하는 원소는 `InternalWithLogId` 타입인데, 이 인터페이스 자체에는 원격 주소나 로컬 포트를 바로 읽는 메서드가 없다. 표준 경로로 주소를 얻으려면 모든 소켓에 대해 `channelz.getSocket(socketId)`로 `InternalInstrumented<SocketStats>`를 꺼낸 뒤 비동기 `getStats()` `ListenableFuture`를 하나씩 언래핑해야 한다. 연결 수가 많을수록 조회 시점 비용이 커진다.

그런데 Netty 기반 gRPC 서버에서 `getServerSockets()`가 반환하는 실제 구현체는 `io.grpc.netty.NettyServerTransport`다. 이 클래스는 Netty의 `Channel`을 돌려주는 패키지 프라이빗 메서드 `channel()`을 갖고 있고, `Channel`에서는 `remoteAddress()`와 `localAddress()`를 Future 대기 없이 즉시 읽을 수 있다.

PR #10428은 715줄짜리 빌더 대신 `io.grpc.netty` 패키지에 38줄짜리 `NettyUtils` 하나만 남겼다.

```java
// grpc/src/main/java/io/grpc/netty/NettyUtils.java (커밋 957f1bafb0)
package io.grpc.netty;

import io.netty.channel.Channel;

public class NettyUtils {

    /**
     * Get NettyServerTransport::channel through package-private hack
     * @param transport NettyServerTransport
     * @return channel
     */
    public static Channel extractChannel(Object transport) {
        if (transport instanceof NettyServerTransport) {
            return ((NettyServerTransport) transport).channel();
        }
        return null;
    }

}
```

이 메서드는 `transport`가 `NettyServerTransport`가 아니면 `null`을 반환한다. 따라서 호출 측에서 Netty 구현체에 대한 가정 없이 폴백 경로로 안전하게 넘어갈 수 있다.

![GET /channelz/sockets 요청이 InternalChannelzSocketLookup의 5초 TTL 캐시와 NettyUtils 고속 경로·getStats Future 폴백 2단계 해석을 거쳐 DefaultChannelzService에서 통계를 일괄 조회하는 흐름 도식](/images/diagrams/pinpoint-grpc-channelz-lookup.webp)

---

## 조회 계층의 책임 분리와 단위 테스트 구성

이전 `ChannelzController`는 `InternalChannelz.instance()`를 필드에 직접 들고 `ChannelzRegistry` 조회, `SocketStats` 언래핑, `ObjectMapper` JSON 직렬화, HTML 렌더링을 한 클래스에서 처리했다. 엔드포인트도 `/getSocket`, `/findSocket`, `/html/getServer`, `/html/getSpanReceiver`처럼 액션 중심으로 흩어져 있었다.

PR #10428은 조회 경로를 네 컴포넌트로 나누고 REST 리소스 경로를 정리했다.

| 컴포넌트 | 역할 | 주요 의존성 |
| --- | --- | --- |
| `ChannelzController` | HTTP 요청 파라미터 수신, JSON 및 `text/html` 응답 반환 | `ChannelzService`, `ChannelzSocketLookup` |
| `ChannelzSocketLookup` / `InternalChannelzSocketLookup` | 서버·소켓 목록을 5초 메모이제이션하고 `remoteAddress`·`localPort` 조건으로 `SocketEntry` 필터링 | `InternalChannelz`, `NettyUtils` |
| `ChannelzService` / `DefaultChannelzService` | `logId` 또는 `serverName` 기준으로 `SocketStatsWithId`·`ServerStatsWithId` 조회 | `InternalChannelz`, `ChannelzRegistry` |
| `ChannelzRegistry` / `DefaultChannelzRegistry` | 서버 `logId`와 `serverName` 양방향 조회(`register`, `getLogId`, `getServerName`) | `ConcurrentMap<Long, String>` |

`ChannelzController`의 엔드포인트는 `/channelz/sockets/{logId}`, `/channelz/sockets?remoteAddress=...&localPort=...`, `/channelz/servers`, `/channelz/servers/{name}`로 정리되었고, 같은 URI에 `produces = MediaType.TEXT_HTML_VALUE` 매핑을 추가해 요청 헤더에 따라 JSON과 HTML을 나눠 응답한다.

### `InternalChannelzSocketLookup`의 메모이제이션과 2단계 해석

`InternalChannelzSocketLookup`은 요청마다 전체 소켓 목록을 다시 순회하지 않도록 Guava의 `Suppliers.memoizeWithExpiration`으로 전체 `SocketEntry` 목록을 5초간 캐시한다. 각 소켓의 주소는 `resolveSocket()`에서 두 단계로 해석한다.

```java
// collector/.../service/InternalChannelzSocketLookup.java (커밋 957f1bafb0)
private SocketEntry resolveSocket(InternalWithLogId socket) {
    SocketEntry entry = resolveSocketWithNettyAssumption(socket);
    if (entry != null) {
        return entry;
    }

    return resolveSocketWithoutAssumption(socket);
}

private SocketEntry resolveSocketWithNettyAssumption(InternalWithLogId socket) {
    Channel channel = NettyUtils.extractChannel(socket);
    if (channel == null) {
        return null;
    }

    return SocketEntry.compose(channel.remoteAddress(), channel.localAddress(), socket.getLogId().getId());
}

private SocketEntry resolveSocketWithoutAssumption(InternalWithLogId socket) {
    long socketId = socket.getLogId().getId();
    InternalInstrumented<SocketStats> socketInst = this.channelz.getSocket(socketId);
    if (socketInst == null) {
        return null;
    }

    SocketStats stats = unwrapFuture(socketInst.getStats());
    return SocketEntry.compose(stats.remote, stats.local, socketId);
}
```

운영 런타임에서는 `NettyUtils.extractChannel(socket)` 고속 경로가 동작해 `getStats()` Future 대기를 건너뛰고, Netty 전송 객체가 아닌 테스트 대역이나 다른 전송 구현체에서는 `resolveSocketWithoutAssumption()`이 `SocketStats`를 읽어 같은 `SocketEntry`를 생성한다.

`DefaultChannelzService`는 이렇게 찾은 ID 목록을 받아 `getSocketStatsList(List<Long> ids)`에서 `Futures.allAsList(futures)`로 통계를 일괄 수집(타임아웃 10초)하거나, 단건 `getSocketStats(long logId)`(3초), `getAllServerStats()`(서버당 1초), `getServerStats(String serverName)`(3초)를 제공한다.

### 주입 구조 변경과 단위 테스트 검증 범위

`DefaultChannelzService`와 `InternalChannelzSocketLookup`은 모두 `@Autowired(required = false) InternalChannelz channelz`를 생성자로 받아 주입값이 없으면 `InternalChannelz.instance()`를 쓰도록 설계했다. 덕분에 테스트에서는 전역 싱글턴 대신 Mockito 목 객체를 주입해 조회 로직을 독립적으로 검증할 수 있다.

- `ChannelzTestUtils`: 테스트용 `SocketStats`, `ServerStats`, `TransportStats` 생성 헬퍼와 `SimpleInternalInstrumented<T>`, 즉시 완료되는 `ImmediateFuture<T>` 구현을 제공한다.
- `DefaultChannelzServiceTest`: `getSocketStats`, `getSocketStatsList`, `getAllServerStats`, `getServerStats`에서 `InternalChannelz` 통계 반환값과 `ChannelzRegistry`의 서버 이름 매핑이 정확히 조합되는지 검증한다.
- `InternalChannelzLookupTest`: 목 `InternalChannelz`에 서버와 `SimpleInternalInstrumented<SocketStats>` 소켓을 심고, `lookup.find("123.234.123.234", 2345)`가 해당 `socketId`를 반환하는지 검증한다.
- `DefaultChannelzRegistryTest`: 기존의 소켓 등록·삭제 및 메모리 누수 테스트 4건을 제거하고, 서버 `register` / `getLogId` / `getServerName` 동작과 중복 등록 무시 여부를 검증하는 `shouldAddServer()`로 단순화했다.

전환 효과는 곧바로 gRPC 업그레이드 이력에서 확인되었다. 커밋 `957f1bafb0`이 병합(2023년 10월 22일)된 지 19일 뒤인 2023년 11월 10일, 커밋 `ce8ac69c1c`([#10497](https://github.com/pinpoint-apm/pinpoint/issues/10497))은 gRPC를 `1.49.2`에서 `1.59.0`으로 10개 마이너 버전이나 올렸지만 `pom.xml`, `realtime-collector/pom.xml`, 테스트용 `AgentClientMock.java` 3개 파일만 수정하고 끝났다. (후속 기록: 이후 2024~2026년에 걸쳐 gRPC가 `1.62.2`, `1.64.1`, `1.68.1`을 거쳐 `1.85.1`까지 업그레이드되는 동안에도 `NettyUtils.java`는 단 한 줄도 수정되지 않았다.)

---

## 남아 있는 트레이드오프와 한계

715줄짜리 커스텀 빌더를 제거했지만 모든 비공개 API 의존과 운영 제약이 사라진 것은 아니다. 실제 코드에서 확인되는 한계는 네 가지다.

1. **`@Internal` API와 패키지 프라이빗 브릿지의 잔존**: `InternalChannelz`, `InternalInstrumented`, `InternalWithLogId`는 모두 gRPC의 `@Internal` 어노테이션이 붙은 내부 API다. `NettyUtils` 역시 Javadoc에 명시했듯 `io.grpc.netty` split-package 접근에 의존하는 패키지 프라이빗 우회다. 다만 gRPC 업그레이드 시 깨질 수 있는 결합 면적을 715줄짜리 서버 빌더 전체에서 38줄짜리 선택적 최적화(실패 시 폴백 가능)로 줄인 절충이다.
2. **`ServerFactory`의 일시적 리플렉션과 후속 정리**: `PinpointNettyServerBuilder`를 지운 직후 `ServerFactory`에는 한 가지 과제가 남았다. gRPC 기본 통계와 트레이싱을 끄기 위해 `NettyServerBuilder` 내부의 private `serverImplBuilder` 필드에 접근해야 했는데, 커밋 `957f1bafb0`은 `NettyServerBuilder.class.getDeclaredField("serverImplBuilder")` 리플렉션(`extractServerImplBuilder`)으로 이를 처리했다. 이 방식은 내부 필드명 변경이나 JDK 모듈 캡슐화에 취약한 한계가 남아 있었다. (후속 기록: 2024년 7월 커밋 `831d303379`에서 gRPC가 제공하는 `InternalNettyServerBuilder` 정적 헬퍼를 호출하는 `NettyStatsOptions.disableStats()`로 교체되면서 이 리플렉션은 제거되었다.)
3. **스냅샷 상한, 선형 탐색, 5초 캐시 지연**: `InternalChannelzSocketLookup.getAllEntries()`는 `channelz.getServers(0, 10000)`과 `channelz.getServerSockets(serverId, 0, 10000)`를 단발 호출한다. `end` 플래그를 확인해 다음 페이지를 이어서 읽지 않으므로 서버당 소켓이 10,000개를 넘으면 이후 소켓은 조회에서 누락된다. 또한 5초 TTL 메모이제이션 때문에 방금 연결되거나 종료된 소켓 상태가 최대 5초 지연 반영되며, 조회 시마다 캐시된 전체 `SocketEntry`를 선형 스캔한다.
4. **동시 종료 시 리스트 길이 불일치와 주소 파싱 가정**: `DefaultChannelzService.getSocketStatsList(List<Long> ids)`는 전달받은 `ids` 중 `channelz.getSocket(id)`가 `null`이 아닌 항목만 `futures` 리스트에 추가한 뒤, 마지막 `zipSocketStatsWithId(ids, stats)`에서 `ids.size() != stats.size()`이면 `IllegalArgumentException`을 던진다. 5초 캐시에서 가져온 소켓 중 하나라도 직전에 연결이 끊기면 조회 전체가 실패할 수 있는 구조다. 또한 `SocketEntry.compose()`는 `remote.toString()`과 `local.toString()`이 `/127.0.0.1:12345` 형태라고 가정하고 `:` 기준으로 분리한 뒤 선두 1문자를 잘라내므로 IPv6 주소 표기나 호스트명이 붙은 `InetSocketAddress` 문자열에는 취약하다. 더불어 `InternalChannelzLookupTest`는 `SimpleInternalInstrumented`를 사용해 폴백 경로만 검증하므로, `NettyUtils.extractChannel()` 고속 경로 자체는 별도 통합 테스트 없이는 단위 테스트에서 실행되지 않는다.

---

## 정리

Pinpoint Collector의 Channelz 소켓 추적 개선(PR #10428)은 내부 API를 완전히 없애기보다 결합 면적과 상태 중복을 줄이는 방향으로 구조를 바꾼 사례다.

- 연결 생성 핫 패스에 715줄짜리 `PinpointNettyServerBuilder`와 6단계 리스너·필터 체인을 심어 소켓 `logId`를 이중 저장하던 구조를 제거하고, 표준 `NettyServerBuilder`로 복귀했다.
- 소켓 주소 탐색은 모니터링 요청 시점에 `InternalChannelz`를 조회하는 온디맨드 모델로 전환하고, `ChannelzController`, `ChannelzSocketLookup`, `ChannelzService`, `ChannelzRegistry`로 책임을 나눴다.
- Netty 소켓 주소 조회의 Future 언래핑 비용은 38줄짜리 `io.grpc.netty.NettyUtils` 브릿지와 폴백 경로의 조합으로 최소화해, 직후 이어진 gRPC `1.49.2` → `1.59.0` 업그레이드(후속 `1.85.1`까지 포함) 과정에서 유지보수 비용을 크게 낮췄다.
- 동시에 10,000건 페이지 상한, 5초 캐시 지연과 동시 종료 시의 `zipSocketStatsWithId` 길이 불일치, IPv4 문자열 파싱 가정 같은 현실적인 제약은 조회 계층의 후속 개선 지점으로 남아 있다.
