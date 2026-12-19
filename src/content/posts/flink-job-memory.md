---
title: "Flink Job을 내렸는데 왜 TaskManager 메모리는 남을까"
description: "Pinpoint HBase 2 전환 과정에서 Flink Job 재배포마다 TaskManager 메모리가 증가한 원인을 추적하고, 클래스로더를 붙잡던 스레드·static 타이머·Netty 자원 정리와 그 한계를 정리한다."
topic: "Pinpoint APM · Flink"
date: 2026-12-19T17:23:06+09:00
category: 기술
---

일반 서버 애플리케이션은 배포 시 프로세스가 종료되므로 스레드, 소켓, 다이렉트 메모리가 OS에 의해 일괄 회수된다. 반면 Apache Flink에서는 TaskManager JVM이 계속 살아 있는 상태에서 Job만 사용자 코드 클래스로더(`UserCodeClassLoader`) 단위로 교체된다.

Pinpoint의 Flink 집계 Job을 HBase 2 클라이언트로 전환하던 시점([Pinpoint Issue #9922](https://github.com/pinpoint-apm/pinpoint/issues/9922))에 Job을 취소하고 재배포할 때마다 TaskManager 메모리가 누적 증가하는 문제가 발생했다. `TcpSourceFunction.cancel()`에서 Spring `ApplicationContext`를 조회해 `ConfigurableApplicationContext.close()`를 호출하고 있었지만, 컨테이너 외부에 남은 참조들이 이전 Job의 클래스로더 회수를 막고 있었다.

## Job 취소 후에도 남는 데몬 스레드와 클래스로더 참조

Flink에서 Job 취소 후 이전 Job의 클래스가 GC되려면 해당 `UserCodeClassLoader`로 이어지는 강참조 경로가 모두 끊어져야 한다([Apache Flink 클래스 로딩 디버깅 문서](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/debugging/debugging_classloading/)).

```text
[살아 있는 백그라운드 스레드 (GC Root)]
        │
        ▼
[실행기 큐 / 주기 작업 인스턴스]
        │
        ▼
[작업 클래스 / HBase 클라이언트 클래스]
        │
        ▼
[Job UserCodeClassLoader] ──▶ 이전 Job이 로드한 클래스와 static 필드 전체
```

라이브러리 내부의 백그라운드 워커나 타이머가 데몬 스레드(`daemon = true`)로 생성되어 있더라도 Flink에서는 안전하지 않다. 데몬 스레드는 JVM 프로세스 종료 시에만 정리되며, TaskManager JVM이 살아 있는 동안은 계속 GC 루트로 남는다. 살아 있는 스레드가 실행기 작업 객체나 콜백을 참조하면 해당 클래스와 `UserCodeClassLoader`, 이전 배포본의 클래스·static 필드 전체가 힙과 메타스페이스에 잔존한다.

## HBase 2 클라이언트 전환 시 남은 네 가지 자원

Pinpoint HBase 2 전환([PR #9933](https://github.com/pinpoint-apm/pinpoint/pull/9933/files), `hbase-shaded-client` HBase 2.4.11) 이후 종료 경로를 추적한 결과, `ApplicationContext.close()`만으로 닫히지 않는 자원이 네 군데 있었다.

### 1. `HTableMultiplexer`의 내부 플러시 워커

Pinpoint는 비동기 HBase 쓰기에 `HTableMultiplexer`를 사용한다. HBase 2.4.11의 [`HTableMultiplexer.java`](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/client/HTableMultiplexer.java#L105-L135) 생성자는 내부 `ScheduledExecutorService`(`HTableFlushWorker-%d`)를 생성하고, 실제 쓰기 발생 시 [쓰기 경로](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/client/HTableMultiplexer.java#L245-L253)에서 `scheduleAtFixedRate`로 주기적 플러시 작업을 등록한다.

그러나 `HTableMultiplexer.close()`는 `getConnection().close()`만 호출하고 내부 `executor`를 종료하지 않는다. 또한 기존 Pinpoint의 `HBaseAsyncOperationFactory`는 `TableMultiplexerAsyncOperation` 내부에서 `HTableMultiplexer`를 생성해 넘기기만 하고 종료 시 `close()`를 호출하지 않았다.

PR #9933에서는 `HBaseAsyncOperationFactory`가 `DisposableBean`을 구현하고 `HTableMultiplexer`를 직접 생성·보관하도록 변경했다. 빈 소멸 시 `hTableMultiplexer.close()`를 호출한 뒤, 리플렉션으로 `HTableMultiplexer`의 `executor` 필드를 조회해 `shutdown()`을 실행한다.

### 2. `AbstractRpcClient`의 `static` 실행기와 타이머

HBase 2.4.11 [`AbstractRpcClient.java`](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/ipc/AbstractRpcClient.java#L93-L102)에는 유휴 연결을 정리하는 `IDLE_CONN_SWEEPER` 실행기와 RPC 타임아웃을 관리하는 `WHEEL_TIMER`가 `static` 필드로 선언되어 있다. `WHEEL_TIMER`는 Netty [`HashedWheelTimer`](https://netty.io/4.1/api/io/netty/util/HashedWheelTimer.html)이며, 한 번 시작되면 `stop()`이 호출되기 전까지 자체 워커 스레드가 계속 동작한다.

[`AbstractRpcClient.close()`](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/ipc/AbstractRpcClient.java#L487-L508)는 해당 인스턴스가 등록한 유휴 연결 정리 작업만 취소하고 `static` 자원은 종료하지 않는다. 장기 실행 단일 서버 프로세스에서는 합리적이지만, Job 클래스로더가 반복 교체되는 TaskManager에서는 잔존 스레드가 된다.

이를 공통 HBase 코드에 직접 넣지 않고 `commons-hbase`의 `ConnectionFactoryBean`에 선택 주입되는 `HadoopResourceCleanerRegistry` 인터페이스를 추가했다. HBase 2 Flink 모듈의 `Hbase2HadoopResourceCleanerRegistry`가 커넥션 종료 시 리플렉션으로 `IDLE_CONN_SWEEPER.shutdown()`과 `WHEEL_TIMER.stop()`을 호출하도록 연결했다.

### 3. Netty 이벤트 루프와 다이렉트 버퍼 아레나

기본 Netty 이벤트 루프는 외부에서 수명을 제어하기 어렵다. `Hbase2HadoopResourceCleanerRegistry`는 직접 생성한 `NioEventLoopGroup`(스레드 접두사 `Pinpoint-RPCClient-NioEventLoopGroup`)을 `NettyRpcClientConfigHelper.setEventLoopConfig(...)`로 주입하고, 종료 시 `shutdownGracefully()`를 호출한다. `shutdownGracefully()`는 비동기 종료 요청이므로 반환 직후 스레드와 작업이 즉시 종료되었다고 가정해서는 안 된다.

또한 `PoolArenaCleaner`를 추가해 HBase가 셰이딩한 Netty `PooledByteBufAllocator.DEFAULT`의 `directArenas` 필드를 리플렉션으로 꺼낸 뒤 각 `PoolArena`의 `finalize()`를 호출해 다이렉트 버퍼 청크 해제를 시도했다.

### 4. `Bootstrap.close()` 분리와 정리 설정 파일 분리

기존 `TcpSourceFunction.cancel()` 종료 진입점에도 문제가 있었다.

```java
// 수정 전: cancel()이 getInstance()를 먼저 부른다
ApplicationContext applicationContext =
        Bootstrap.getInstance(globalJobParameters.toMap()).getApplicationContext();
if (applicationContext != null) {
    ((ConfigurableApplicationContext) applicationContext).close();
}
```

이미 닫혔거나 초기화되지 않은 상태에서 `cancel()`이 호출되면 `getInstance()`가 `Bootstrap`을 새로 생성할 여지가 있었고, `close()` 이후에도 `Bootstrap`의 `static instance` 참조가 해제되지 않았다. PR #9933에서는 `Bootstrap.close()`를 추가해 기존 `instance`가 존재할 때만 `ConfigurableApplicationContext.close()`를 호출하고 `instance = null`로 참조를 비웠다.

이어진 [PR #9939](https://github.com/pinpoint-apm/pinpoint/pull/9939/files)에서는 `Hbase2HadoopResourceCleanerRegistry` 빈 정의를 `applicationContext-flink-extend.xml`에서 `applicationContext-flink-clean.xml`로 분리해, 확장 인터셉터 설정 전체를 복제하지 않고 정리용 빈만 독립 적용할 수 있게 했다.

## 리플렉션과 `static` 정리의 한계와 클래스로더 경계

PR #9933은 네 가지 자원을 한 번에 정리했기 때문에, 전체 메모리 증가분에서 `HTableFlushWorker`, `WHEEL_TIMER`, 다이렉트 버퍼 각각의 기여 비중을 사후에 분리해 단정할 수는 없다. 구현 방식에도 다음 한계와 위험이 남는다.

| 정리 대상 | PR #9933의 접근 | 남아 있는 위험과 한계 |
| --- | --- | --- |
| `HTableMultiplexer.executor` | 리플렉션으로 private 필드 조회 후 `shutdown()` | HBase 내부 필드명이 바뀌면 조용히 실패(경고 로그만 출력) |
| `AbstractRpcClient` `IDLE_CONN_SWEEPER` / `WHEEL_TIMER` | `static` 필드 리플렉션 조회 후 `shutdown()` / `stop()` | 클래스가 공용 클래스로더에 올라가면 같은 TaskManager의 다른 Job까지 영향 |
| `NioEventLoopGroup` | 커스텀 그룹 주입 후 `shutdownGracefully()` | 비동기 종료라 호출 직후 완전 종료를 보장하지 않음 |
| `PooledByteBufAllocator.DEFAULT` `directArenas` | 리플렉션으로 배열을 꺼내 `arena.finalize()` 직접 호출 | private 필드 의존 + 다른 사용자가 버퍼를 쓰고 있는지 확인하지 않음 |

특히 `static` 정리와 `PoolArena.finalize()` 호출은 클래스로더 배치에 민감하다. `static` 필드의 공유 범위는 JVM 전체가 아니라 클래스를 로드한 클래스로더 단위다. HBase 셰이디드 클라이언트가 Job JAR 안에 포함되어 각 Job의 `UserCodeClassLoader`로 독립 로드된다면 정리 영향도 해당 Job 안에 머문다. 반대로 여러 Job을 실행하는 TaskManager에서 해당 라이브러리가 부모(공용) 클래스로더에 배치되어 있다면, 한 Job의 취소 정리가 실행 중인 다른 Job의 RPC 타이머와 다이렉트 버퍼 풀을 중단시킬 수 있다. `PoolArenaCleaner` 역시 다른 코드의 버퍼 참조 여부를 확인하지 않으므로 단독 Job 전제가 깨지는 환경에서는 사용하면 안 된다.

## 재현 및 검증 절차

`HTableMultiplexer`의 `HTableFlushWorker` 주기 작업은 생성 직후가 아니라 실제 쓰기가 발생할 때 등록되므로, 단순 시작-취소 반복으로는 재현되지 않을 수 있다. 반드시 같은 TaskManager에서 실제 HBase 쓰기를 수행한 뒤 Job 취소·재배포를 여러 차례 반복해야 하며, 다음 세 항목을 분리해 확인한다.

1. **스레드 잔존 여부**: 종료 요청 후 `shutdownGracefully()`가 완료될 시간을 두고 스레드 덤프를 떠서 `HTableFlushWorker-%d`, `Pinpoint-RPCClient-NioEventLoopGroup`, Netty 타이머 스레드가 배포 회차만큼 누적되지 않았는지 확인한다.
2. **클래스로더 참조 경로**: 힙 덤프에서 이전 Job의 `UserCodeClassLoader` 인스턴스가 회수되었는지 확인하고, 남아 있다면 GC 루트에서 클래스로더까지의 최단 참조 경로(Path to GC Roots)를 추적한다.
3. **오프힙과 RSS 추이**: 클래스로더 수가 정상화된 뒤에도 다이렉트 버퍼 사용량과 TaskManager 프로세스 RSS가 배포 회차에 비례해 계속 증가하는지 확인한다. 버퍼 풀의 일정 수준 재사용 유지와 배포 횟수에 비례하는 누수는 증가 기울기가 다르다.

## 정리

단일 프로세스 재시작 모델에서는 드러나지 않는 라이브러리 내부의 `static` 자원과 미종료 워커 스레드가 Flink TaskManager처럼 클래스로더를 반복 교체하는 환경에서는 곧바로 메모리 누수로 이어진다.

- HBase 2 전환 시 `HTableMultiplexer.executor`, `AbstractRpcClient`의 `static` 실행기·타이머, Netty `NioEventLoopGroup` 및 `PoolArena`, `Bootstrap`의 `static instance`를 종료 경로에서 함께 정리하도록 보완했다(PR #9933, PR #9939).
- 리플렉션 기반 `static`·버퍼 풀 정리는 HBase 내부 구현 변경에 취약하며, 공용 클래스로더 환경에서는 다른 Job에 영향을 줄 수 있으므로 클래스로더 격리 전제를 명확히 확인하고 적용해야 한다.
