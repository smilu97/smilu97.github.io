---
title: "Web과 Collector 사이를 Redis로 갈라놓기까지"
description: "Pinpoint 실시간 조회(ATC·ATD·Echo)를 직접 연결에서 Redis Pub/Sub과 채널 추상화로 옮기며 마주한 수명 주기, 취소 전파, 전환 검증의 경계를 정리한다."
topic: "Pinpoint APM · Redis"
date: 2026-12-19
category: "기술"
order: 2
---

Pinpoint에서 실시간 활성 스레드 차트를 띄우거나 스레드 덤프를 조회할 때, 브라우저가 연결된 Web 노드와 대상 Agent의 상시 연결을 보유한 Collector 노드는 서로 다른 인스턴스인 경우가 많다. 기존 Pinpoint는 Web과 Collector를 직접 클러스터 연결로 묶고, 그 내부에 Thrift 기반 경로와 gRPC 경로를 함께 유지했다.

여러 PR을 거쳐 이 구조를 두 구간으로 분리했다. Web과 Collector 사이는 Redis로 분리하고, Collector와 Agent 사이의 명령 실행은 gRPC로 통일하는 방향이다. 이 과정에서 단계적 활성화 전략, 비지속 Pub/Sub 위의 요청-응답 수명 관리, 취소 전파의 경계, 공통 채널 추상화와 전송 의미론 차이를 순서대로 정리해야 했다.

```text
[기존]
Browser --(WebSocket/HTTP)--> Web <--(직접 클러스터 연결)--> Collector <--(Thrift / gRPC)--> Agent

[전환 후]
Browser --(WebSocket/HTTP)--> Web <--(Redis Pub/Sub / Channel)--> Collector <--(gRPC)--> Agent
```

## 직접 연결에서 Redis Pub/Sub 경로로의 단계적 도입

첫 단계는 활성 스레드 개수 조회(ATC, Active Thread Count)였다. [PR #9695](https://github.com/pinpoint-apm/pinpoint/pull/9695)는 WebSocket으로 들어온 실시간 조회 요청을 Web이 Redis에 발행하고, 대상 Agent를 보유한 Collector가 응답을 발행하면 Web이 이를 수신해 브라우저로 전달하는 경로를 추가했다.

여기서 중요한 설계는 배포와 활성화의 분리다. 초기 PR에서 Web과 Collector 모두 `redis-realtime.enabled` 기본값을 `false`로 두어 코드를 먼저 병합해도 기존 직접 연결 경로가 유지되게 했다(이후 모듈 정리 과정에서 설정 키는 `pinpoint.modules.realtime.enabled`로 변경되었다). 같은 WebSocket 엔드포인트에 기존 핸들러와 Redis 기반 핸들러가 동시에 빈으로 등록될 수 있는 문제는 `PinpointWebSocketHandler`에 `getPriority()` 우선순위를 두고 `PinpointWebSocketHandlerManager`가 매핑별로 높은 우선순위 핸들러 하나를 선택하도록 처리했다.

이어서 [PR #9767](https://github.com/pinpoint-apm/pinpoint/pull/9767/files)에서 스레드 덤프(ATD, Active Thread Dump)와 연결 확인(Echo)까지 Redis Pub/Sub 경로로 확장하면서 세 기능의 응답 특성이 명확히 구분되었다.

| 기능 | 응답 형태 | 종료 조건 | Reactor 모델 |
| --- | --- | --- | --- |
| ATC (활성 스레드 개수) | WebSocket 연결이 유지되는 동안 반복 전송 | 클라이언트가 화면을 닫거나 대상을 바꿀 때 종료 | `Flux` (스트림) |
| ATD (활성 스레드 덤프) | 요청 1건당 덤프 결과 1건 | 단건 응답 수신 또는 타임아웃 시 종료 | `Mono` (단건) |
| Echo (연결 확인) | 요청 1건당 확인 응답 1건 | 단건 응답 수신 또는 타임아웃 시 종료 | `Mono` (단건) |

같은 Redis Pub/Sub 위에서 동작하더라도 스트림 응답(`Flux`)과 단건 응답(`Mono`)은 종료 조건이 다르며, 이는 구독 해제와 타임아웃 설계로 이어진다.

## Redis Pub/Sub 기반 요청-응답 수명 관리와 취소 경계

[Redis Pub/Sub 전달 특성(Delivery Semantics)](https://redis.io/docs/latest/develop/pubsub/#delivery-semantics)상 메시지는 저장되지 않고 최대 한 번(at-most-once) 전달되며, 발행 시점에 구독하지 않은 클라이언트에는 재전달되지 않는다.

따라서 Web은 요청(demand)을 발행하기 전에 응답(supply) 채널을 먼저 구독해야 하고, 돌아온 응답은 요청 식별자로 매칭해야 한다. 어느 Collector도 응답하지 않거나 네트워크 장애로 메시지가 유실될 때 무한 대기를 막기 위해 Web 측 타임아웃도 필수다.

또한 브라우저 탭 종료로 WebSocket이 끊기거나 단건 요청이 타임아웃으로 끝났을 때 응답 채널 구독을 해제하지 않으면 로컬 구독 객체가 누수된다. [PR #10080](https://github.com/pinpoint-apm/pinpoint/pull/10080/files)은 Reactor의 `doFinally` 종료 신호로 이 누수를 차단했다.

```java
// redis/.../pubsub/endpoint/PubSubMonoClientImpl.java (PR #10080)
final Identifier id = identifierFactory.get();
final SubChannel<SupplyMessage<S>> supplyChannel = supplyRouter.apply(id);
final SubConsumer<SupplyMessage<S>> subConsumer = new ShortTermSubConsumer<>(sink, id, subscriptionRef);
final Subscription subscription = supplyChannel.subscribe(subConsumer);
subscriptionRef.set(subscription);

demandRouter.apply(id).publish(DemandMessage.ok(id, demand));

return sink.asMono()
        .doFinally(e -> subscription.unsubscribe())
        .timeout(this.options.getRequestTimeout());
```

응답 채널 구독(`supplyChannel.subscribe`) 후 요청 발행(`demandRouter.apply(id).publish`) 순서를 지키고, `Mono` 타임아웃 상류에 `doFinally(e -> subscription.unsubscribe())`를 배치했다. 타임아웃이나 호출자 취소 신호가 발생하면 상류로 전파되어 로컬 구독이 해제된다. `Flux` 클라이언트(`PubSubFluxClientImpl`)도 `sink.asFlux().doFinally(e -> subscription.unsubscribe())`로 같은 정리 경로를 연결했다.

다만 Web에서 로컬 응답 구독을 해제해도 Collector나 Agent에서 이미 시작된 명령이 즉시 취소되지는 않는다. Redis Pub/Sub에는 TCP 연결 종료처럼 상대방에 자동 전달되는 취소 프레임이 없다. Web 구독 해제 이후 Collector 스트림의 만료 시간과 Agent 명령 종료 조건은 서버·스트림 종료 정책으로 별도 관리해야 한다.

## 공통 채널 추상화와 전송 계층 의미론의 차이

실시간 조회 기능이 늘어나면서 서비스 코드가 Redis Pub/Sub 구현 세부에 직접 의존하는 구조를 분리할 필요가 생겼다. [PR #10209](https://github.com/pinpoint-apm/pinpoint/pull/10209/files)은 `channel` 모듈을 추가해 전송 수단과 서비스 프로토콜을 두 계층으로 나눴다.

하위 계층에는 `PubChannel`, `SubChannel`, `ChannelProvider` 인터페이스를 두고, Redis Pub/Sub 구현체(`RedisPubChannelProvider` / `RedisSubChannelProvider`)와 Redis Streams 구현체(`RedisStreamPubChannelProvider` / `RedisStreamSubChannelProvider`)를 붙였다. 상위 계층에는 단건과 스트림을 구분하는 `MonoChannelServiceProtocol`과 `FluxChannelServiceProtocol`을 두어 `ATCServiceProtocolConfig`, `ATDServiceProtocolConfig`, `EchoServiceProtocolConfig`가 요청·응답 타입, `JacksonSerde` 직렬화, 채널 URI, 타임아웃만 선언하도록 정리했다.

```java
// realtime-common/.../config/ATCServiceProtocolConfig.java (PR #10209)
ChannelServiceProtocol.<ATCDemand, ATCSupply>builder()
        .setDemandSerde(JacksonSerde.byClass(objectMapper, ATCDemand.class))
        .setDemandPubChannelURIProvider(demand -> URI.create(RedisPubSubConstants.SCHEME + ":demand:atc-2"))
        .setDemandSubChannelURI(URI.create(RedisPubSubConstants.SCHEME + ":demand:atc-2"))
        .setSupplySerde(JacksonSerde.byClass(objectMapper, ATCSupply.class))
        .setSupplyChannelURIProvider(
                demand -> URI.create(RedisPubSubConstants.SCHEME + ":supply:atc-2:" + demand.getId()))
        .setDemandInterval(Duration.ofSeconds(5))
        .buildFlux();
```

공통 인터페이스로 구현을 교체할 수 있게 되었지만, 하부 전송 계층의 전달 의미론까지 동일해지는 것은 아니다. Redis Pub/Sub은 저장과 재전달이 없는 휘발성 브로드캐스트이고, Redis Streams는 로그에 기록을 남기고 소비 위치를 추적한다. URI 스킴 변경만으로 유실 허용 여부나 내구성이 자동으로 일치한다고 가정하면 안 된다.

## Thrift 경로 제거와 전환 검증 체크리스트

[PR #10369](https://github.com/pinpoint-apm/pinpoint/pull/10369/files)에서 기존 Thrift·클러스터 라우팅 계층(`ClusterPointRouter`, `DefaultRouteHandler`, `StreamRouteHandler`, `CommandThriftToGrpcMessageConverter`, 옛 `PinpointGrpcServer` 등)을 제거하고, Collector와 Agent 사이의 명령 경로를 `realtime-collector`의 gRPC 전용 서비스(`GrpcCommandService`, `GrpcAgentConnection`, `GrpcActiveThreadCountService`, `GrpcActiveThreadDumpService`, `GrpcEchoService`)로 재구성했다.

이 과정에서 `ChannelServiceServerImpl`에 `IgnoreDemandException` 처리가 추가되었다. Web이 Redis로 브로드캐스트한 요청은 모든 Collector에 전달되지만 대상 Agent를 연결해 둔 Collector는 하나뿐이다. Agent를 보유하지 않은 Collector가 실패 응답을 발행하면 Web이 정상 응답을 받기 전에 요청을 실패로 종료할 수 있다. 따라서 미보유 Collector는 `IgnoreDemandException`을 발생시키고 `onErrorComplete(IgnoreDemandException.class)`로 무시하며, 보유한 Collector만 응답 채널에 결과를 발행한다.

공개 PR 이력을 기준으로 이 전환을 검증하거나 장애를 점검할 때 확인할 항목은 네 가지다.

1. **순차 전환 구간 불일치 점검**: Web과 Collector 설정이 동시에 반영되지 않아 Web만 새 경로를 사용하고 수신 Collector가 없는 상태에서 요청이 지정된 타임아웃 안에 실패 처리되는지 확인한다.
2. **다중 Collector 격리 확인**: 여러 Collector를 띄운 상태에서 대상 Agent를 보유하지 않은 Collector가 성공 응답이나 오류 응답을 발행하지 않고 무시하는지 검증한다.
3. **기존 기능과의 동등성 확인**: 같은 Agent에 대해 ATD와 Echo 응답이 기존 경로와 일치하는지, ATC가 연속 시간 창에서 끊김 없이 갱신되는지 대조한다.
4. **취소·지연 시 구독 누수 계측**: WebSocket 강제 종료나 Collector 응답 지연 이후 활성 응답 구독 수가 기준선으로 복귀하는지 확인한다. 성공/실패 여부뿐 아니라 타임아웃 비율과 요청당 구독 수를 함께 계측해야 정리 경로 회귀를 잡을 수 있다.

## 정리

Pinpoint의 실시간 조회 경로를 직접 클러스터 연결에서 Redis 기반 채널로 분리하는 작업은 브로커 도입 자체보다 경계 조건을 코드로 고정하는 과정이었다.

- 기능 플래그와 핸들러 우선순위로 배포와 활성화를 분리해 점진적 전환 경로를 확보했다.
- 비지속 Pub/Sub 위에서 선구독-후발행 순서와 `doFinally` 구독 해제를 적용하고, Web 구독 해제와 Collector/Agent 명령 취소의 비대칭성을 구분했다.
- `channel` 추상화 뒤에서도 Pub/Sub과 Streams의 전송 의미론 차이를 유지해 고려하고, 다중 Collector 환경에서 미보유 노드의 요청을 `IgnoreDemandException`으로 무시하도록 정리한 뒤 기존 Thrift 경로를 제거했다.
