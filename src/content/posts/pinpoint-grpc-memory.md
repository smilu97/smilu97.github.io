---
title: Pinpoint gRPC 메모리가 늘어난 두 가지 원인
description: 보내지 못한 PPing 응답과 실행되지 못한 정리 콜백이 Collector에 각각 무엇을 남기는지 살펴봅니다.
topic: Pinpoint APM · gRPC
date: 2026-12-19
order: 1
---

Collector의 메모리가 계속 증가할 때 힙 크기만 보면 서로 다른 문제를 같은 증상으로 묶기 쉽습니다. Pinpoint의 두 수정은 메모리에 남은 항목부터 달랐습니다. 하나는 스트림이 받아들이지 못한 응답이었고, 다른 하나는 연결이 닫힌 뒤에도 정리되지 않은 컨텍스트였습니다.

## PPing 응답이 송신 버퍼에 쌓이는 경로

Agent와 Collector는 gRPC의 양방향 `pingSession` 스트림으로 연결 상태를 확인합니다. Collector의 `AgentService`는 Agent에서 `PPing`을 받으면 응답을 만듭니다. [이슈 #9264](https://github.com/pinpoint-apm/pinpoint/issues/9264)에는 일부 스트림에서 전송이 막힌 상태가 지속되고, 그동안 Collector의 응답이 계속 대기열에 들어가는 문제가 기록돼 있습니다. 애플리케이션의 `onNext` 호출은 수신 측이 메시지를 처리했다는 확인을 기다리지 않습니다.

[PR #9266](https://github.com/pinpoint-apm/pinpoint/pull/9266/files)은 응답 옵저버가 `ServerCallStreamObserver`인 경우 `isReady()`를 확인합니다. 준비되지 않은 스트림에는 해당 회차의 ping 응답을 넣지 않고 빈도를 제한한 경고를 남깁니다. 일반 `StreamObserver`에는 준비 상태를 조회할 수 없어 기존 응답 경로를 유지합니다. 아래 예시는 전송 판단만 줄여 쓴 것입니다.

```java
if (isReady(responseObserver)) {
    responseObserver.onNext(reply);
} else {
    logger.warn("ping message is ignored: stream is not ready");
}
```

이 선택이 성립하는 이유는 버려도 되는 주기적 확인 메시지이기 때문입니다. `isReady()`는 현재 상태를 나타내는 신호여서 직후에 상태가 달라질 수 있고, 전송 완료나 버퍼의 절대 상한을 보장하지 않습니다. 각 응답에 업무 데이터가 있다면 건너뛰었을 때 읽는 쪽이 어떻게 복구할지부터 설계해야 합니다.

## 종료 콜백이 실행기를 기다리는 경로

[이슈 #9323](https://github.com/pinpoint-apm/pinpoint/issues/9323)은 `handleCommand` 스트림의 `onComplete` 리스너가 거부되면 `ContextCloser`가 실행되지 않는다고 설명합니다. 일이 몰려 종료 콜백까지 거부되면 끊어진 연결에 대한 참조가 남습니다. 대기열 길이가 회복되더라도 이미 놓친 종료 이벤트가 돌아와 주지는 않습니다.

<figure class="flow">
<figcaption>같은 메모리 증가를 만드는 두 경로</figcaption>
<ol>
<li>송신 정체 → PPing 응답이 전송을 기다림</li>
<li>실행기 포화 → 종료 콜백이 거부됨</li>
<li>종료 처리 누락 → 연결 컨텍스트가 남음</li>
</ol>
</figure>

[PR #9324](https://github.com/pinpoint-apm/pinpoint/pull/9324/files)는 `ServerCallExecutorSupplier`를 연결해 Agent receiver의 서버 실행기와 호출용 실행기를 분리했습니다. 호출 실행기에 기존 `serverExecutor` 설정을 넘기고, 서버 실행기는 코어 스레드와 큐 용량을 0으로 두되 최대 스레드 수에는 구성값을 사용합니다. 이슈 본문은 cached thread pool을 논의했지만 최종 설정에는 최대 스레드 수가 있습니다. 분리는 한 실행기의 대기열 포화가 다른 실행기로 번지는 경로를 줄입니다. 각 실행기의 포화와 종료 콜백 거부 가능성은 구성과 부하 조건에 맞춰 별도로 확인해야 합니다.

## 두 가설을 따로 검증하는 방법

공개 이슈에서 문제가 일어나는 경로를 찾고 PR diff에서 대응하는 조건문과 실행기 설정을 대조했습니다. 운영에서 검증한다면 두 재현의 관측 대상을 분리합니다.

1. **송신 정체.** Agent가 Collector 응답을 소비하지 않는 동안 ping을 계속 보내게 합니다. 준비 상태가 거짓인 동안 응답이 추가로 큐에 들어가는지 확인합니다. 힙을 비교할 때는 `PPing` 인스턴스의 개수와 해당 객체를 붙들고 있는 전송 경로를 함께 봅니다.
2. **종료 정리.** 업무 호출 실행기를 포화시킨 채 기존 command 스트림을 닫습니다. 큐 깊이 외에도 종료 콜백 실행 횟수와 연결 레지스트리 크기를 봅니다. 테스트가 끝나고 부하가 빠졌을 때 레지스트리가 기준선으로 돌아와야 종료 정리가 확인됩니다.

재현에서 운 좋게 힙이 내려가는 것만으로 두 수정의 효과를 구분하기 어렵습니다. 첫 번째 테스트는 응답의 유입을, 두 번째 테스트는 종료된 연결 참조의 해제를 확인합니다. 위 절차는 공개 변경을 기준으로 구성한 검증 방법이고, 별도의 부하 시험 수치는 인용하지 않았습니다.
