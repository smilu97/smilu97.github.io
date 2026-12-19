---
title: Pinpoint 실시간 조회를 Redis Pub/Sub으로 옮긴 과정
description: Web과 Collector의 직접 연결을 걷어내면서 요청·응답 채널, 구독 수명과 전환 순서를 어떻게 다뤘는지 정리합니다.
topic: Pinpoint APM · Redis
date: 2026-12-19
order: 2
---

Pinpoint에서 현재 실행 중인 스레드 개수를 열어 보면, Web은 대상 Agent에 연결된 Collector에게 결과를 받아야 합니다. 기존 경로에서는 Web과 Collector의 직접 연결이 요청을 운반했고, Collector가 Agent 쪽 명령을 실행했습니다. Web–Collector 구간을 Redis Pub/Sub으로 옮기면서 Web이 의존하는 주소와 요청의 수명 관리 방식이 바뀌었습니다. Web이 Collector의 연결을 직접 다루던 자리에 요청 식별자, 응답 구독, 종료 조건이 들어왔습니다.

## 먼저 스레드 개수 조회를 옮기기

[PR #9695](https://github.com/pinpoint-apm/pinpoint/pull/9695)는 활성 스레드 개수 조회에 새 경로를 도입했습니다. Web이 WebSocket 요구를 모아 조회 수요를 발행하고, Collector는 자신이 보유한 Agent 연결을 찾아 응답을 발행합니다. Web은 응답을 받아 WebSocket으로 전달합니다. 당시에는 Collector와 Agent 사이에 Thrift와 gRPC 연결을 모두 다루는 분기가 있었습니다.

<figure class="flow">
<figcaption>Redis 경로에서 요청과 응답이 움직이는 순서</figcaption>
<ol>
<li>Web이 응답 채널을 구독하고 조회 요청을 발행</li>
<li>담당 Collector가 Agent 연결을 찾아 명령을 실행</li>
<li>Collector가 결과를 발행하고 Web이 조회 화면에 전달</li>
</ol>
</figure>

이 PR의 Web과 Collector용 `redis-realtime.enabled` 설정은 각각 기본값이 꺼져 있었습니다. Web은 같은 WebSocket 매핑에 두 핸들러가 있을 때 우선순위로 선택하게 했습니다. 따라서 새 경로를 넣는 변경과 사용을 시작하는 설정 변경을 나눌 수 있었습니다. 설정을 순차로 바꿀 때는 Web만 새 경로를 선택해 요청을 발행하고 수신 가능한 Collector가 없는 조합도 점검 대상입니다. 공개 설정은 이런 조합의 점검 근거이며, 실제 운영 배포 순서는 해당 PR에서 확인할 수 없습니다.

[PR #9767](https://github.com/pinpoint-apm/pinpoint/pull/9767/files)은 스레드 개수(ATC)에 더해 스레드 덤프(ATD)와 연결 확인(Echo) 경로에도 Redis Pub/Sub을 적용했습니다. 스레드 개수는 반복 결과를 보내지만 덤프나 Echo는 한 번의 응답으로 끝납니다. 세 조회가 같은 전송 수단을 쓰더라도 각 요청의 종료 조건은 달라야 합니다.

## 응답 구독이 닫히는 조건

Pub/Sub은 잠시 연결이 끊긴 소비자에게 메시지를 나중에 재전달해 주지 않습니다. [Redis 전달 보장 문서](https://redis.io/docs/latest/develop/pubsub/#delivery-semantics) Web은 요청을 발행하기 전에 응답 구독을 준비하고, 요청 ID를 기준으로 결과를 연결해야 합니다. 그리고 응답이 오지 않았을 때는 Web이 기다릴 시간을 직접 정해야 합니다. 코드로 수명 순서를 줄이면 다음과 같습니다.

```java
Subscription reply = replyChannel.subscribe(consumerFor(requestId));
requestChannel.publish(request);
return response.asMono()
    .doFinally(signal -> reply.unsubscribe())
    .timeout(requestTimeout);
```

[PR #10080](https://github.com/pinpoint-apm/pinpoint/pull/10080/files)은 `Mono`와 `Flux`의 종료 신호에 `unsubscribe()`를 연결했습니다. 단건 `Mono`에는 기존 타임아웃을 유지했습니다. 호출자가 취소하거나 타임아웃으로 상류 구독이 취소되면, 기다리던 로컬 응답 구독도 정리되는 구조입니다. Web의 구독이 닫히는 것과 이미 발행된 명령이 Collector나 Agent에서 즉시 중단되는 것은 별개의 보장입니다. 남은 작업이 언제 끝나는지는 서버와 스트림 쪽 종료 정책까지 확인해야 합니다.

## 전송을 추상화하고 기존 경로를 걷어내기

[PR #10209](https://github.com/pinpoint-apm/pinpoint/pull/10209/files)는 `channel` 모듈을 추가해 발행·구독 채널과 단건·스트림 요청의 프로토콜을 분리했습니다. 조회 서비스는 자기 요청과 응답 타입, 직렬화, 시간 제한을 제공합니다. Redis Pub/Sub과 Redis Streams 제공자는 이 채널 인터페이스를 구현합니다. 두 제공자의 저장·전달 동작은 서로 다르므로 공통 인터페이스만으로 유실과 재전달 정책을 판단할 수 없습니다.

마지막으로 [PR #10369](https://github.com/pinpoint-apm/pinpoint/pull/10369/files)는 실시간 조회의 기존 Thrift 경로를 제거하고 Collector에서 Agent 쪽 gRPC 명령 구현을 재구성했습니다. 즉 Redis는 Web과 Collector 사이의 경로에 들어갔고 Collector와 Agent 사이의 명령에는 gRPC가 남았습니다.

## 전환을 검증하는 방법

공개 PR의 기본값, 핸들러 선택, 클라이언트 구독 로직, 삭제된 연결 클래스를 대조해 위 순서를 확인했습니다. 배포에서 두 경로의 동등성을 확인하려면 같은 Agent에 대해 덤프와 Echo 응답이 같은 대상을 가리키는지, 스레드 개수는 시간 창 안에서 끊김 없이 도착하는지 봅니다. 여러 Collector가 뜬 상태에서는 대상 Agent에 연결되지 않은 Collector가 요청을 성공 처리하지 않는지도 확인합니다.

웹소켓 연결을 끊거나 응답을 의도적으로 지연한 다음에도 활성 응답 구독 수가 기준선으로 돌아오는지 확인합니다. 타임아웃 비율과 요청당 구독 수를 함께 보면, 정상 응답 테스트에서 놓치기 쉬운 수명 문제가 드러납니다. Pub/Sub 전환을 검증하는 기준에는 답을 받은 경우와 답을 받지 못한 경우가 모두 들어갑니다.
