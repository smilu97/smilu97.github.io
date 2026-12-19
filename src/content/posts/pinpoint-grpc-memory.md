---
title: "Collector 힙을 채운 두 갈래 gRPC 경로"
description: "Pinpoint Collector에서 힙 메모리가 비슷하게 불어나지만, 한쪽은 ping 응답 적체였고 다른 한쪽은 실행기 포화로 밀려난 연결 종료 콜백이었다."
topic: "Pinpoint APM · gRPC"
date: 2026-12-19
category: "기술"
order: 1
---

모니터링 그래프만 들여다보면 메모리 증가는 늘 한 가지 표정을 짓는다. 힙 사용량이 천천히 계단을 오르다 GC 뒤에도 바닥으로 돌아오지 않고, 어느 시점부터는 회수할 공간이 줄어든다. Pinpoint Collector에서 gRPC 관련 메모리 증가를 추적할 때도 겉으로 드러난 징후는 닮아 있었다. 심지어 문제가 터진 서비스들이 같은 `grpcAgentReceiver` 아래 묶여 있었다.

그런데 실제 힙 안에 남는 객체와 그것이 풀리지 않는 이유는 두 경우에서 완전히 달랐다. 하나는 상대가 받아 가지 못하는 응답을 송신 대기열에 끝없이 얹어 두는 쪽([#9264](https://github.com/pinpoint-apm/pinpoint/issues/9264))이었고, 다른 하나는 스트림이 닫힐 때 정리 작업을 맡긴 콜백이 스레드 풀 문턱에서 거절당해 연결 컨텍스트가 그대로 덩그러니 남는 쪽([#9323](https://github.com/pinpoint-apm/pinpoint/issues/9323))이었다. 둘을 "gRPC 메모리 누수"라는 하나의 이름으로 뭉뚱그리면 원인도, 패치도, 재현 절차도 전부 어긋난다.

## 비슷한 곡선, 다른 힙의 내용물

Pinpoint Collector의 Agent 수신부(`grpcAgentReceiver`)는 `agentServiceList`로 세 서비스를 한 서버에 올린다. 에이전트 정보와 생존 확인을 받는 `AgentService`, SQL·API·문자열 메타데이터를 받는 `MetadataService`, 그리고 양방향 명령 스트림을 열어 두는 `GrpcCommandService`다. 같은 gRPC 서버 위에서 돌아가다 보니 부하가 걸리거나 네트워크가 흔들릴 때 Collector 힙이 치솟으면 먼저 이 수신부를 의심하게 된다.

하지만 힙에 무엇이 쌓이는지 따라가 보면 경로가 둘로 갈라진다.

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

앞의 문제는 **백프레셔 신호를 보지 않고 계속 밀어 넣어서** 생긴다. 뒤의 문제는 **한 번뿐인 정리 이벤트가 큐 포화에 휩쓸려 증발해서** 생긴다. 같은 Collector 프로세스에서, 같은 gRPC 스택을 쓰는데도 메커니즘이 정반대에 가깝다.

## 받지 않는 상대에게 계속 쌓이는 PPing

`AgentService`의 `pingSession`은 Agent와 Collector 사이에 열어 두는 양방향 스트림이다. Agent가 주기적으로 `PPing`을 보내면 Collector의 `StreamObserver<PPing>`가 `onNext`에서 새 `PPing`을 만들어 `responseObserver.onNext(replay)`로 돌려보낸다.

얼핏 보면 "하나 받고 하나 돌려보내니 균형이 맞지 않나" 싶어진다. 함정은 gRPC `StreamObserver.onNext()`의 성격에 있다. `onNext()`는 상대편이 메시지를 실제로 읽어 들일 때까지 기다리지 않는다. 전송 계층의 송신 버퍼에 메시지를 넘기고 곧바로 돌아온다. 네트워크가 막혔거나 특정 스트림의 수신 쪽이 응답을 소비하지 못한 채 정체되면, `onNext()` 호출 자체는 예외 없이 통과하면서도 Collector 쪽 송신 대기열에는 `PPing` 응답 객체가 꼬리를 물고 쌓인다.

이 문제를 다룬 [PR #9266](https://github.com/pinpoint-apm/pinpoint/pull/9266/files)의 변경은 단순하지만 정확히 백프레셔 경계를 짚는다. 응답 옵저버가 `ServerCallStreamObserver`라면 보내기 전에 `isReady()`를 물어보고, 준비되지 않은 상태에서는 그 회차의 `PPing` 응답을 건너뛰며 빈도 제한 로거(`ThrottledLogger`)로 경고만 남긴다.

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

세부적으로 짚어 둘 지점이 세 가지 있다.

첫째, `isReady()` 분기가 `ServerCallStreamObserver` 타입 검사 뒤에 놓였다. gRPC의 기본 `StreamObserver` 인터페이스에는 흐름 제어 준비 상태를 묻는 메서드가 없다. 실제 서버 런타임에서는 `ServerCallStreamObserver` 구현체가 들어오지만, 테스트 대역이나 일반 `StreamObserver`로 호출되는 경우에는 상태를 조회할 수 없으므로 기존처럼 전송 경로(`return true`)를 유지한다.

둘째, 이 방식이 성립하는 전제는 대상 메시지가 **드롭해도 괜찮은 주기적 상태 확인(`PPing`)**이라는 점이다. 한 번의 ping 응답을 건너뛰더라도 다음 주기에 다시 확인하면 되고, 정체된 스트림에 경고를 매번 쏟아 내면 이번엔 로그가 병목이 되므로 `ThrottledLogger`로 100회당 한 번꼴로 출력 빈도를 제한했다. 반면 유실되면 정합성이 깨지는 업무 데이터 스트림에 똑같이 "안 준비됐으면 버리기"를 복사해 붙이면 조용한 데이터 손실로 이어진다. 그런 경로라면 드롭 대신 소비 측 재시도나 재동기화 같은 복구 전략이 먼저 있어야 한다.

셋째, `isReady()`의 의미를 과신해서는 안 된다. `isReady()`는 호출하는 그 순간 송신 버퍼가 임계치 아래인지를 알려 주는 스냅샷 신호일 뿐이다. `true`를 돌려받은 직후 다른 쓰기나 네트워크 정체로 상태가 뒤집힐 수 있고, 호출 자체가 전송 완료나 버퍼 메모리의 절대 상한을 보증하지도 않는다. 그래도 정체가 지속되는 구간에서 `PPing`이 무제한 적재되는 고리를 끊어 주는 데는 분명한 방어선 역할을 한다.

## 사라진 onComplete가 남긴 연결 컨텍스트

두 번째 경로는 훨씬 음흉하다. ping 응답 적체는 스트림이 막혀 있는 동안 계속 눈덩이처럼 불어나지만, [이슈 #9323](https://github.com/pinpoint-apm/pinpoint/issues/9323)에서 드러난 문제는 **단 한 번의 실행 거절**이 영구적인 잔존으로 굳어 버린다.

`GrpcCommandService`는 `handleCommand`와 `handleCommandV2`로 Agent와의 명령 스트림을 관리한다. 연결이 열리면 `PinpointGrpcServer`를 `PinpointGrpcServerRepository`에 등록하고, 스트림이 끝날 때 `onCompleted`나 `onError` 경로를 통해 등록을 해제한다. gRPC 내부에서도 스트림이 닫힐 때 컨텍스트를 정리하는 `ContextCloser` 같은 종료 리스너가 실행기를 거쳐 돈다.

문제는 호출 처리와 서버 수준의 종료 리스너가 **같은 `serverExecutor` 스레드 풀**을 나눠 쓰고 있었을 때 벌어진다. 일시적인 트래픽 폭증이나 느린 처리로 그 실행기의 스레드와 대기 큐가 가득 차면, 그 시점에 제출된 `handleCommand` 스트림의 `onComplete` 리스너 실행이 거부(rejected)된다. 일반 요청이 한 건 거절되는 것과 종료 콜백이 거절되는 것은 차원이 다르다. 종료 이벤트는 스트림이 닫히는 순간 딱 한 번만 발행된다. 잠시 뒤 부하가 빠져 실행기 큐가 텅 비더라도, 이미 놓쳐 버린 `ContextCloser`나 정리 콜백은 다시 불리지 않는다. 결과적으로 끊어진 연결의 컨텍스트 참조가 힙에 그대로 남아 누적된다.

[PR #9324](https://github.com/pinpoint-apm/pinpoint/pull/9324/files)는 gRPC가 제공하는 `ServerCallExecutorSupplier`를 `ServerFactory`와 `GrpcReceiver`에 연결해 두 책임을 갈라놓았다.

```java
// grpc/.../server/ServerFactory.java (PR #9324)
serverBuilder.executor(this.serverExecutor);

if (this.callExecutor != null) {
    serverBuilder.callExecutor(this.callExecutor);
}
```

`SimpleServerCallExecutorSupplier`를 통해 호출 실행기(`grpcAgentServerCallExecutor`)를 따로 꽂아 주고, `applicationContext-collector-grpc.xml`에서는 두 빈의 풀 구성을 다르게 잡았다.

| Spring 빈 이름 | 역할 | 풀 구성 (PR #9324 머지 기준) |
| --- | --- | --- |
| `grpcAgentServerCallExecutor` | 개별 gRPC 호출 처리 (`callExecutor`) | 기존 `grpcAgentReceiverConfig.serverExecutor` 설정 그대로 전달, `metricRegistry` 모니터링 연결 |
| `grpcAgentServerExecutor` | 서버 수준 수명·리스너 처리 (`executor`) | `corePoolSize = 0`, `queueCapacity = 0`, `maxPoolSize = #{grpcAgentReceiverConfig.serverExecutor.threadSize}` |

여기서 이슈 논의와 실제 머지된 코드 사이의 미묘한 차이를 놓치지 말아야 한다. 이슈 논의 과정에서는 서버 실행기를 cached thread pool처럼 운영하는 방향이 거론되었지만, 실제 반영된 `ExecutorFactoryBean` 설정을 보면 `corePoolSize`와 `queueCapacity`를 `0`으로 두어 `SynchronousQueue` 기반으로 즉시 스레드를 붙이되 `maxPoolSize`에는 `serverExecutor.threadSize` 상한을 걸어 두었다. 무한 스레드 생성을 피하려는 절충이다.

그러니 이 패치의 효과 역시 정확히 선을 그어 이해해야 한다. 호출 실행기의 큐가 포화되었을 때 그 여파가 곧장 서버 실행기의 종료 콜백 거부로 번지는 전파 경로는 끊겼다. 하지만 서버 실행기 자체에도 `maxPoolSize` 상한이 있고, 호출 실행기도 여전히 포화될 수 있다. 두 실행기 각각의 적정 크기와 거부 발생 여부는 트래픽 특성과 설정값에 맞춰 따로 점검해야 한다.

## 두 경로를 섞지 않고 검증하는 법

원인이 둘이라면 검증 시나리오도 둘이어야 한다. 단순히 "부하를 걸고 힙 그래프가 평평한지 본다"는 식의 통합 확인만으로는 한쪽 회귀가 다른 쪽에 가려지기 쉽다. 공개된 변경 사항을 기준으로 보면 각 경로는 다음처럼 떼어 내어 확인하는 편이 확실하다.

송신 버퍼 적체(PR #9266)를 검증할 때는 실행기를 일부러 포화시킬 필요가 없다. 반대로 Agent 쪽이 응답을 읽지 않는 상태로 `PPing`만 계속 흘려보내 스트림을 정체시키는 것이 핵심이다. `ServerCallStreamObserver.isReady()`가 `false`로 떨어진 구간에서 Collector 송신 대기열에 응답이 계속 추가되는지, 경고 로그가 의도한 빈도 제한대로 찍히는지, 그리고 힙 스냅샷 안에서 `PPing` 인스턴스 개수와 송신 경로 참조가 멈추는지를 함께 본다.

종료 콜백 거부(PR #9324)를 검증할 때는 정반대 조건을 만든다. `grpcAgentServerCallExecutor`가 포화 상태에 들어가도록 업무 호출을 밀어 넣은 상태에서, 열려 있던 `handleCommand` 스트림을 닫는다. 이때 실행기 큐 깊이만 쳐다봐서는 부족하다. 호출 실행기가 막혀 있는 와중에도 종료 콜백이 실제로 몇 번 실행되었는지, `PinpointGrpcServerRepository` 같은 연결 레지스트리 크기가 줄어드는지, 그리고 부하가 걷힌 뒤 레지스트리와 연결 컨텍스트가 실험 전 기준선으로 돌아오는지를 확인해야 한다.

힙이 자라는 현상 앞에서 가장 위험한 습관은 "예전에 고친 그 gRPC 누수가 또 났나 보다" 하고 단정 짓는 것이다. 한쪽은 상대가 안 읽어서 송신 큐가 부풀었고, 다른 한쪽은 실행기가 막혀서 단 한 번의 정리 신호를 잃어버렸다. 같은 `grpcAgentReceiver` 안에서 나란히 터진 두 이슈는, 결국 힙 덤프의 참조 사슬을 끝까지 따라가 객체의 출신을 가르기 전에는 같은 병이라고 부를 수 없다는 사실을 꽤 또렷하게 보여 준다.
