---
title: "Web과 Collector 사이를 Redis로 갈라놓기까지"
description: "Pinpoint 실시간 조회(ATC·ATD·Echo)를 직접 연결에서 Redis Pub/Sub과 채널 추상화로 옮기며 마주한 수명 주기, 취소 전파, 전환 검증의 경계."
topic: "Pinpoint APM · Redis"
date: 2026-12-19
category: "기술"
order: 2
---

Pinpoint 화면에서 애플리케이션 노드를 클릭해 실시간 활성 스레드 차트를 띄우거나, 지금 멈춰 있는 스레드 덤프를 당겨 올 때 요청은 생각보다 먼 길을 돌아간다. 브라우저가 붙어 있는 곳은 여러 대 중 하나의 Web 노드이고, 정작 대상 Agent와 상시 연결을 쥐고 있는 곳은 또 다른 Collector 노드다. 오랫동안 Pinpoint는 이 사이를 Web과 Collector 간의 직접 클러스터 연결로 이어 두었고, 그 안쪽에는 과거 Thrift 기반 경로와 gRPC 경로가 얽혀 공존했다.

이 구조를 둘로 잘라내는 작업이 여러 단계의 PR을 거쳐 진행되었다. Web과 Collector 사이는 Redis를 두고 느슨하게 떼어 내되, Collector와 Agent 사이의 명령 실행은 gRPC로 남기는 방향이다. 그림으로 그리면 두 구간이 깔끔하게 나뉘지만, 실제 코드로 옮길 때는 전환 순서, 비지속 메시징 위의 요청-응답 수명, 취소 전파의 한계, 추상화 계층의 경계까지 하나씩 맞물려 돌아가야 했다.

```text
[기존]
Browser --(WebSocket/HTTP)--> Web <--(직접 클러스터 연결)--> Collector <--(Thrift / gRPC)--> Agent

[전환 후]
Browser --(WebSocket/HTTP)--> Web <--(Redis Pub/Sub / Channel)--> Collector <--(gRPC)--> Agent
```

## 직접 연결을 두 구간으로 가른 첫 단추

첫 변화는 활성 스레드 개수 조회(ATC, Active Thread Count)에서 시작되었다. [PR #9695](https://github.com/pinpoint-apm/pinpoint/pull/9695)는 WebSocket으로 들어온 실시간 조회 수요를 Web이 Redis에 발행하고, 대상 Agent를 실제로 쥐고 있는 Collector가 응답을 발행하면 Web이 받아 브라우저로 넘기는 경로를 도입했다.

이때 눈에 띄는 선택은 **배포와 활성화의 분리**다. 초기 도입 PR에서 Web과 Collector 양쪽 모두 `redis-realtime.enabled` 기본값을 `false`로 두어, 코드를 먼저 올리더라도 기존 직접 연결 경로가 그대로 동작하게 만들었다(이후 모듈이 정리되면서 설정 키는 `pinpoint.modules.realtime.enabled`로 자리 잡았다). 같은 WebSocket 엔드포인트에 기존 핸들러와 새 Redis 기반 핸들러가 동시에 빈으로 뜰 수 있는 상황은 `PinpointWebSocketHandler`에 우선순위(`getPriority()`)를 두고 `PinpointWebSocketHandlerManager`가 매핑별로 높은 우선순위 하나를 고르도록 풀어냈다. 코드를 합치는 순간 강제로 트래픽이 넘어가는 위험을 피하기 위한 완충 장치였다.

곧이어 [PR #9767](https://github.com/pinpoint-apm/pinpoint/pull/9767/files)에서 스레드 덤프(ATD, Active Thread Dump)와 연결 확인(Echo)까지 Redis Pub/Sub 경로로 확장되면서, 세 기능의 성격 차이가 코드 구조에 그대로 드러났다.

| 기능 | 응답 형태 | 종료 조건 | Reactor 모델 |
| --- | --- | --- | --- |
| ATC (활성 스레드 개수) | WebSocket 연결이 유지되는 동안 반복 전송 | 클라이언트가 화면을 닫거나 대상을 바꿀 때 종료 | `Flux` (스트림) |
| ATD (활성 스레드 덤프) | 요청 1건당 덤프 결과 1건 | 단건 응답 수신 또는 타임아웃 시 종료 | `Mono` (단건) |
| Echo (연결 확인) | 요청 1건당 확인 응답 1건 | 단건 응답 수신 또는 타임아웃 시 종료 | `Mono` (단건) |

같은 Redis Pub/Sub을 타더라도 스트림 응답과 단건 응답은 끝나는 조건이 다르다. 이 차이가 다음 단계에서 구독 정리와 타임아웃 설계로 곧장 이어진다.

## 저장 없는 Pub/Sub 위에서 요청-응답 수명 맞추기

[Redis Pub/Sub의 전달 특성(Delivery Semantics)](https://redis.io/docs/latest/develop/pubsub/#delivery-semantics)은 냉정하다. 메시지는 저장되지 않고 최대 한 번(at-most-once) 전달되며, 발행 시점에 연결이 끊겨 있었거나 아직 구독을 걸지 않은 구독자에게는 지나간 메시지를 다시 보내 주지 않는다.

이 성질 위에서 요청-응답을 조립하려면 순서가 뒤바뀌어서는 안 된다. Web은 요청(demand)을 발행하기 전에 **응답(supply) 채널을 먼저 구독**해야 하고, 돌아온 응답은 요청 식별자로 자기 것과 매칭해야 한다. 그리고 어느 Collector도 답하지 않거나 네트워크가 잠깐 흔들려 응답이 증발했을 때 무한 대기에 빠지지 않도록 Web 쪽 타임아웃이 반드시 따라붙어야 한다.

문제는 응답을 기다리는 쪽이 먼저 자리를 떠났을 때다. 브라우저 탭이 닫혀 WebSocket이 끊기거나 단건 요청이 타임아웃으로 끝났는데도 응답 채널 구독이 해제되지 않으면, 로컬 구독 객체가 쌓이게 된다. [PR #10080](https://github.com/pinpoint-apm/pinpoint/pull/10080/files)은 이 구멍을 Reactor 종료 신호(`doFinally`)로 막았다. 실제 `PubSubFluxClientImpl`과 `PubSubMonoClientImpl`의 흐름을 보면 순서가 한눈에 들어온다.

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

응답 채널을 먼저 구독(`supplyChannel.subscribe`)한 뒤 요청을 발행(`demandRouter.apply(id).publish`)하고, `Mono`에는 기존의 요청 타임아웃을 유지한 채 상류에 `doFinally(e -> subscription.unsubscribe())`를 걸었다. 타임아웃이 터지거나 호출자가 구독을 취소하면 취소 신호가 거슬러 올라가 `doFinally`에서 로컬 구독을 해제한다. `Flux` 클라이언트(`PubSubFluxClientImpl`) 역시 `sink.asFlux().doFinally(e -> subscription.unsubscribe())`로 같은 정리를 연결했다.

다만 여기서 한 가지 경계를 착각하기 쉽다. **Web에서 로컬 응답 구독을 끊었다고 해서 Collector나 Agent에서 이미 돌아가기 시작한 명령까지 그 즉시 멈추는 것은 아니다.** Redis Pub/Sub에는 TCP 연결 종료처럼 반대편에 자동으로 전달되는 취소 프레임이 없다. Web이 구독을 접은 뒤에도 Collector 쪽 스트림이 얼마나 유지되다 만료되는지, Agent 명령이 어떤 조건에서 닫히는지는 서버와 스트림의 종료 정책으로 따로 확인해야 한다.

## 공통 채널 인터페이스와 달라지지 않는 전송 의미론

기능이 늘어나면서 Redis Pub/Sub 구현 세부가 실시간 서비스 코드에 직접 닿는 구조도 정리할 시점이 왔다. [PR #10209](https://github.com/pinpoint-apm/pinpoint/pull/10209/files)은 별도의 `channel` 모듈을 신설해 전송 수단과 서비스 프로토콜을 분리했다.

구조는 크게 두 층으로 나뉜다. 아래층에는 `PubChannel`, `SubChannel`, `ChannelProvider` 같은 발행·구독 인터페이스가 있고, 그 구현체로 Redis Pub/Sub 제공자(`RedisPubChannelProvider` / `RedisSubChannelProvider`)와 Redis Streams 제공자(`RedisStreamPubChannelProvider` / `RedisStreamSubChannelProvider`)가 나란히 붙는다. 위층에는 단건과 스트림을 구분하는 `MonoChannelServiceProtocol`과 `FluxChannelServiceProtocol`이 자리한다. 덕분에 `ATCServiceProtocolConfig`, `ATDServiceProtocolConfig`, `EchoServiceProtocolConfig` 같은 각 조회 서비스는 요청·응답 타입과 `JacksonSerde` 직렬화, 채널 URI, 타임아웃만 선언해 프로토콜을 조립할 수 있게 되었다.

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

추상화가 깔끔해졌다고 해서 밑바닥 전송 계층의 성질까지 같아지는 것은 아니다. Redis Pub/Sub과 Redis Streams는 둘 다 같은 `ChannelProvider` 인터페이스를 구현하지만, Pub/Sub은 저장도 재전달도 없는 휘발성 브로드캐스트이고 Streams는 로그에 기록을 남기고 소비 위치를 추적하는 구조다. 공통 인터페이스 뒤로 구현을 숨길 수는 있어도 유실 허용 여부나 재전달 의미론까지 공짜로 평준화되지는 않는다. URI 스킴만 갈아 끼우면 내구성이 생길 거라 기대했다가는 운영에서 엉뚱한 가정이 깨진다.

## Thrift 경로를 걷어낸 뒤 남은 검증 체크리스트

마지막 정리는 [PR #10369](https://github.com/pinpoint-apm/pinpoint/pull/10369/files)에서 이루어졌다. 실시간 조회에 매달려 있던 기존 Thrift·클러스터 라우팅 계층(`ClusterPointRouter`, `DefaultRouteHandler`, `StreamRouteHandler`, `CommandThriftToGrpcMessageConverter`, 옛 `PinpointGrpcServer` 등)을 덜어 내고, Collector와 Agent 사이의 명령 경로를 `realtime-collector` 내부의 gRPC 전용 서비스(`GrpcCommandService`, `GrpcAgentConnection`, `GrpcActiveThreadCountService`, `GrpcActiveThreadDumpService`, `GrpcEchoService`)로 재구성했다.

흥미로운 디테일은 `ChannelServiceServerImpl`에 추가된 `IgnoreDemandException`이다. Web이 Redis로 브로드캐스트한 요청은 여러 Collector에 동시에 닿지만, 대상 Agent를 연결해 두고 있는 Collector는 그중 하나뿐이다. 대상 Agent가 없는 Collector가 요청을 실패 응답으로 돌려보내면 Web이 멀쩡한 응답을 받기도 전에 실패로 판단할 수 있다. 그래서 보유하지 않은 Collector는 `IgnoreDemandException`으로 조용히 무시하고(`onErrorComplete(IgnoreDemandException.class)`), 실제 보유한 Collector만 응답 채널에 발행하도록 경계를 다듬었다.

이렇게 공개 PR의 변경 이력을 따라가 보면, 이 전환을 실제로 검증하거나 장애 상황을 점검할 때 확인해야 할 지점이 자연스럽게 네 가지로 추려진다.

1. **순차 전환 구간 불일치 점검**: Web과 Collector의 활성화 설정을 동시에 올리지 못하는 배포 과정에서, Web만 새 경로로 열려 있고 수신하는 Collector가 아직 없는 조합일 때 요청이 정해진 타임아웃 안에 실패 처리되는지 확인한다.
2. **다중 Collector 격리 확인**: Collector를 여러 대 띄운 상태에서, 대상 Agent를 갖고 있지 않은 Collector가 요청을 성공으로 처리하거나 불필요한 오류 응답을 발행하지 않는지 검증한다.
3. **기존 기능과의 동등성 확인**: 같은 Agent를 대상으로 ATD와 Echo의 응답 내용이 기존 경로와 일치하는지, ATC는 연속된 시간 창에서 데이터 끊김 없이 갱신되는지 대조한다.
4. **취소·지연 시 구독 누수 계측**: WebSocket을 강제로 끊거나 Collector 응답을 의도적으로 지연시킨 뒤, 활성 응답 구독 수가 실험 전 기준선으로 돌아오는지 확인한다. 이때 단순히 성공/실패만 보지 않고 타임아웃 비율과 요청당 구독 수를 함께 봐야 정리 경로의 회귀를 놓치지 않는다.

직접 연결 하나를 Redis로 갈라놓는 일은 "가운데 브로커를 하나 둔다"는 문장 한 줄로 요약되기 쉽다. 하지만 실제 오픈소스 저장소에서 다섯 개의 PR이 이어진 과정을 뜯어보면, 진짜 일은 브로커를 꽂는 순간이 아니라 그 뒤에 시작되었다. 스트림과 단건의 수명을 나누고, 구독을 먼저 열고 닫으며, 없는 에이전트 요청을 조용히 흘려보내고, 추상화가 숨기지 못하는 전송 의미론의 차이를 끝까지 의식하는 일. 그 경계들을 하나씩 코드로 못 박고 나서야 비로소 오래된 Thrift 경로를 안전하게 떼어 낼 수 있었다.
