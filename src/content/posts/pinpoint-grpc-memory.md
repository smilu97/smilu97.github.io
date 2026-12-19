---
title: "Collector 힙을 채운 두 갈래 gRPC 경로"
description: "Pinpoint Collector에서 힙 메모리가 비슷하게 불어나지만, 한쪽은 ping 응답 적체였고 다른 한쪽은 실행기 포화로 밀려난 연결 종료 콜백이었다."
topic: "Pinpoint APM · gRPC"
date: 2026-12-19
category: "기술"
order: 1
---

Pinpoint Collector에서 gRPC 관련 힙 메모리 증가를 추적할 때 모니터링 그래프는 비슷하게 나타난다. 힙 사용량이 점진적으로 상승해 GC 이후에도 기준선으로 내려오지 않으며, 문제가 발생한 서비스도 모두 같은 `grpcAgentReceiver`에 속해 있었다.

그러나 힙에 남는 객체와 누수 원인은 두 이슈에서 완전히 달랐다. 하나는 수신 측이 응답을 읽지 못하는 상태에서 송신 대기열에 `PPing` 응답을 계속 적재하는 문제([#9264](https://github.com/pinpoint-apm/pinpoint/issues/9264))였고, 다른 하나는 스트림 종료 시 실행되는 정리 콜백이 포화된 스레드 풀에서 거부되어 연결 컨텍스트가 영구 잔존하는 문제([#9323](https://github.com/pinpoint-apm/pinpoint/issues/9323))였다. 두 사례를 gRPC 메모리 누수 하나로 묶으면 원인 분석, 수정, 검증 절차가 모두 어긋난다.

## 같은 수신부에서 갈라지는 두 메모리 증가 경로

Pinpoint Collector의 Agent 수신부(`grpcAgentReceiver`)는 `agentServiceList`로 세 서비스를 한 gRPC 서버에 올린다. 에이전트 정보와 생존 확인을 처리하는 `AgentService`, SQL·API·문자열 메타데이터를 받는 `MetadataService`, 양방향 명령 스트림을 유지하는 `GrpcCommandService`다. 같은 서버 위에서 동작하므로 힙이 증가할 때 먼저 이 수신부를 점검하게 되지만, 실제 경로는 둘로 나뉜다.

```text
[경로 1: 송신 버퍼 적체 — #9264 / PR #9266]
Agent --(PPing)--> AgentService.pingSession()
                         |
                         v  responseObserver.onNext(replay)  (비동기 적재)
                   gRPC 송신 대기열  <-- 상대가 읽지 못하면 PPing 무한 적체

[경로 2: 종료 콜백 거부 — #9323 / PR #9324]
Agent --(스트림 종료)--> GrpcCommandService.handleCommand()
                         |
                         v  onComplete / ContextCloser 제출
                   공유 serverExecutor (호출 작업으로 포화)
                         |
                         X  RejectedExecutionException -> 콜백 유실
                         v
                   종료된 연결 컨텍스트 영구 잔존 (재발행 없음)
```

첫 번째 경로는 백프레셔 신호를 확인하지 않고 계속 응답을 밀어 넣어 발생하고, 두 번째 경로는 한 번만 발행되는 종료 정리 이벤트가 큐 포화로 유실되어 발생한다.

## 송신 버퍼 백프레셔 미확인으로 인한 `PPing` 적체

`AgentService`의 `pingSession`은 Agent와 Collector 사이의 양방향 스트림이다. Agent가 주기적으로 `PPing`을 전송하면 Collector의 `StreamObserver<PPing>`가 `onNext`에서 새 `PPing`을 생성해 `responseObserver.onNext(replay)`로 응답한다.

요청 1건당 응답 1건을 보내므로 균형이 맞아 보이지만, gRPC `StreamObserver.onNext()`는 상대가 메시지를 소비할 때까지 블록하지 않는다. 전송 계층 송신 버퍼에 메시지를 넣고 즉시 반환하므로, 네트워크가 정체되거나 수신 측이 응답을 읽지 못하면 예외 없이 `onNext()`가 통과하면서 Collector 송신 대기열에 `PPing` 객체가 계속 쌓인다.

[PR #9266](https://github.com/pinpoint-apm/pinpoint/pull/9266/files)은 응답 옵저버가 `ServerCallStreamObserver`인 경우 전송 전 `isReady()`를 확인해, 준비되지 않았으면 해당 회차의 `PPing` 응답을 건너뛰고 빈도 제한 로거(`ThrottledLogger`)로 경고만 기록하도록 수정했다.

```java
// collector/.../receiver/grpc/service/AgentService.java (PR #9266)
private final ThrottledLogger logger = ThrottledLogger.getLogger(AgentService.this.logger, 100);

@Override
public void onNext(PPing ping) {
    // ...
    PPing replay = newPing();
    if (isReady(responseObserver)) {
        responseObserver.onNext(replay);
    } else {
        logger.warn("ping message is ignored: stream is not ready: {}", ServerContext.getAgentInfo());
    }
}

private static boolean isReady(StreamObserver<PPing> responseObserver) {
    if (responseObserver instanceof ServerCallStreamObserver<?>) {
        ServerCallStreamObserver<PPing> observer = (ServerCallStreamObserver<PPing>) responseObserver;
        return observer.isReady();
    }
    return true;
}
```

이 수정에서 확인할 사항은 세 가지다.

1. **`ServerCallStreamObserver` 타입 검사**: 기본 `StreamObserver` 인터페이스에는 흐름 제어 상태를 조회하는 메서드가 없다. 실제 서버 런타임에서는 `ServerCallStreamObserver`가 전달되지만 테스트 대역이나 일반 `StreamObserver`로 호출될 때는 상태를 확인할 수 없으므로 기존 전송 경로(`return true`)를 유지한다.
2. **드롭 가능한 메시지 전제**: 이 방식은 유실되어도 다음 주기에 재확인할 수 있는 주기적 상태 확인(`PPing`)이기 때문에 성립한다. 정체 구간에서 경고 로그가 과도하게 쌓이지 않도록 `ThrottledLogger`로 100회당 1회꼴로 빈도를 제한했다. 유실 시 정합성이 깨지는 업무 데이터 스트림에 같은 드롭 방식을 적용하면 데이터 손실이 발생하므로 소비 측 재시도나 재동기화 전략이 필요하다.
3. **`isReady()`의 한계**: `isReady()`는 호출 시점에 송신 버퍼가 임계치 이하인지만 알려주는 스냅샷 신호다. `true` 반환 직후 다른 쓰기나 네트워크 정체로 상태가 바뀔 수 있으며, 전송 완료나 절대 메모리 상한을 보장하지는 않는다. 다만 지속 정체 구간에서 `PPing`이 무제한 적재되는 경로를 차단하는 방어선 역할을 한다.

## 실행기 포화로 인한 `onComplete` 콜백 거부와 컨텍스트 잔존

[이슈 #9323](https://github.com/pinpoint-apm/pinpoint/issues/9323)은 단 한 번의 실행 거절이 영구적인 메모리 잔존으로 이어지는 문제다.

`GrpcCommandService`는 `handleCommand`와 `handleCommandV2`로 Agent 명령 스트림을 관리한다. 연결이 열리면 `PinpointGrpcServer`를 `PinpointGrpcServerRepository`에 등록하고, 스트림이 닫힐 때 `onCompleted`나 `onError` 경로로 등록을 해제한다. gRPC 내부에서도 스트림 종료 시 컨텍스트를 정리하는 `ContextCloser` 같은 종료 리스너가 실행기를 통해 수행된다.

문제는 일반 호출 처리와 서버 수준의 종료 리스너가 동일한 `serverExecutor` 스레드 풀을 공유할 때 발생했다. 트래픽 급증이나 느린 처리로 실행기 스레드와 대기 큐가 포화되면, 그 시점에 제출된 `handleCommand` 스트림의 `onComplete` 리스너가 거부(rejected)된다. 일반 요청 거절과 달리 종료 이벤트는 스트림이 닫힐 때 한 번만 발행된다. 이후 부하가 해소되어 큐가 비더라도 이미 거부된 `ContextCloser`나 정리 콜백은 재실행되지 않으며, 종료된 연결의 컨텍스트 참조가 힙에 그대로 누적된다.

[PR #9324](https://github.com/pinpoint-apm/pinpoint/pull/9324/files)는 gRPC의 `ServerCallExecutorSupplier`를 `ServerFactory`와 `GrpcReceiver`에 연결해 호출 실행기와 서버 실행기를 분리했다.

```java
// grpc/.../server/ServerFactory.java (PR #9324)
serverBuilder.executor(this.serverExecutor);

if (this.callExecutor != null) {
    serverBuilder.callExecutor(this.callExecutor);
}
```

`SimpleServerCallExecutorSupplier`로 호출 실행기(`grpcAgentServerCallExecutor`)를 분리하고, `applicationContext-collector-grpc.xml`에서 두 빈의 풀 구성을 다르게 설정했다.

| Spring 빈 이름 | 역할 | 풀 구성 (PR #9324 머지 기준) |
| --- | --- | --- |
| `grpcAgentServerCallExecutor` | 개별 gRPC 호출 처리 (`callExecutor`) | 기존 `grpcAgentReceiverConfig.serverExecutor` 설정 그대로 전달, `metricRegistry` 모니터링 연결 |
| `grpcAgentServerExecutor` | 서버 수준 수명·리스너 처리 (`executor`) | `corePoolSize = 0`, `queueCapacity = 0`, `maxPoolSize = #{grpcAgentReceiverConfig.serverExecutor.threadSize}` |

이슈 논의에서는 서버 실행기를 cached thread pool처럼 운영하는 안이 언급되었지만, 실제 머지된 `ExecutorFactoryBean` 설정은 `corePoolSize`와 `queueCapacity`를 `0`으로 두어 `SynchronousQueue` 기반으로 즉시 스레드를 할당하되 `maxPoolSize`를 `serverExecutor.threadSize`로 제한했다. 무한 스레드 생성을 막기 위한 절충이다.

따라서 이 패치는 호출 실행기 큐 포화가 서버 실행기의 종료 콜백 거부로 직접 전파되는 경로를 끊어 준다. 다만 서버 실행기 자체에도 `maxPoolSize` 상한이 있고 호출 실행기도 여전히 포화될 수 있으므로, 두 실행기의 적정 크기와 거부 발생 여부는 트래픽 특성에 맞게 각각 모니터링해야 한다.

## 경로별 분리 검증 방법

원인이 두 갈래이므로 단일 부하 테스트로 힙 그래프만 확인하면 한쪽 회귀가 다른 쪽에 가려질 수 있다. 공개된 변경 기준으로 각 경로를 분리해 검증해야 한다.

- **송신 버퍼 적체 검증(PR #9266)**: 실행기를 포화시킬 필요 없이 Agent 측이 응답을 읽지 않는 상태에서 `PPing`만 계속 보내 스트림을 정체시킨다. `ServerCallStreamObserver.isReady()`가 `false`로 전환된 구간에서 송신 대기열 적재가 멈추는지, `ThrottledLogger` 경고 빈도가 의도대로 제한되는지, 힙 스냅샷에서 `PPing` 인스턴스 수와 송신 경로 참조가 더 늘어나지 않는지 확인한다.
- **종료 콜백 거부 검증(PR #9324)**: 업무 호출로 `grpcAgentServerCallExecutor`를 포화시킨 상태에서 열려 있던 `handleCommand` 스트림을 닫는다. 실행기 큐 깊이뿐 아니라 종료 콜백의 실제 실행 횟수, `PinpointGrpcServerRepository` 크기 감소 여부, 부하 해소 뒤 레지스트리와 연결 컨텍스트가 실험 전 기준선으로 복귀하는지 확인한다.

## 정리

같은 `grpcAgentReceiver`에서 발생한 힙 메모리 증가라도 힙 덤프의 참조 사슬을 따라가 보면 원인과 해법이 다르다.

- `PPing` 송신 버퍼 적체(#9264 / PR #9266)는 백프레셔(`ServerCallStreamObserver.isReady()`)를 확인해 드롭 가능한 상태 확인 메시지를 건너뛰어 차단한다.
- `handleCommand` 종료 콜백 거부(#9323 / PR #9324)는 `ServerCallExecutorSupplier`로 호출 실행기와 서버 수명 실행기를 분리해 단발성 정리 이벤트가 호출 큐 포화에 밀려 유실되는 경로를 차단한다.
- 두 문제는 재현 조건이 정반대이므로 스트림 정체 시나리오와 호출 실행기 포화 시나리오를 분리해 회귀 검증해야 한다.
