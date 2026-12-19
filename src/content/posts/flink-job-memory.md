---
title: "Flink Job을 내렸는데 왜 TaskManager 메모리는 남을까"
description: "Pinpoint HBase 2 전환 과정에서 Flink Job 재배포마다 TaskManager 메모리가 불어난 원인을 추적하고, 클래스로더를 붙잡던 스레드·static 타이머·Netty 자원을 정리하며 마주한 한계를 기록한다."
topic: "Pinpoint APM · Flink"
date: 2026-12-19T17:23:06+09:00
category: 기술
---

일반 서버 애플리케이션을 배포할 때는 종료 과정에 작은 빈틈이 있어도 대개 티가 나지 않는다. 프로세스가 내려가면 운영체제가 스레드도, 열린 소켓도, 다이렉트 메모리도 한꺼번에 회수해 버리기 때문이다. 그런데 Apache Flink 위에서는 그 느슨한 전제가 통하지 않는다. TaskManager JVM은 계속 살아 있고, 그 안에서 Job만 사용자 코드 클래스로더(`UserCodeClassLoader`) 단위로 갈아 끼워진다.

Pinpoint의 Flink 집계 Job을 HBase 2 클라이언트로 옮기던 시점([Pinpoint Issue #9922](https://github.com/pinpoint-apm/pinpoint/issues/9922))에 정확히 이 차이가 문제로 드러났다. Job을 취소하고 다시 올릴 때마다 TaskManager의 메모리가 계단처럼 조금씩 올라갔다. 처음에는 종료 훅이 빠져 있나 싶었다. 코드를 열어 보니 `TcpSourceFunction.cancel()` 안에서는 이미 Spring `ApplicationContext`를 가져와 `ConfigurableApplicationContext.close()`를 호출하고 있었다. Spring 컨테이너를 닫았는데도 메모리가 내려오지 않는다면, 컨테이너 바깥에서 무언가가 이전 Job의 세계를 통째로 붙잡고 있다는 뜻이었다.

## 데몬 스레드는 Job이 끝나도 죽지 않는다

Flink에서 Job을 취소했을 때 이전 Job의 클래스들이 GC 대상이 되려면, 그 Job을 읽어 들인 사용자 클래스로더로 향하는 강참조 사슬이 전부 끊어져야 한다. [Apache Flink의 클래스 로딩 디버깅 문서](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/debugging/debugging_classloading/)가 가장 먼저 경고하는 지점도 여기다.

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

여기서 자주 빠지는 함정이 데몬 스레드다. 라이브러리 코드를 읽다 보면 백그라운드 워커나 타이머 스레드가 `daemon = true`로 만들어져 있어 안심하기 쉽다. 하지만 데몬 스레드는 JVM 프로세스가 종료될 때 함께 정리될 뿐, Flink Job이 취소된다고 멈추지 않는다. TaskManager JVM은 그대로 살아 있으므로, 종료되지 않은 데몬 스레드는 여전히 살아 있는 GC 루트로 남는다. 스레드 하나가 실행기의 작업 객체나 콜백을 쥐고 있으면 그 클래스가, 그 클래스가 속한 `UserCodeClassLoader`가, 결과적으로 이전 배포본 전체가 힙과 메타스페이스에 고스란히 매달린다.

## HBase 2 클라이언트가 남기고 간 네 가지 흔적

Pinpoint의 HBase 2 전환 작업([PR #9933](https://github.com/pinpoint-apm/pinpoint/pull/9933/files))에서 `hbase-shaded-client`(HBase 2.4.11)로 갈아탄 뒤 종료 경로를 하나씩 뜯어보니, `ApplicationContext.close()`만으로는 닫히지 않는 자원이 네 군데나 겹쳐 있었다.

### 1. `HTableMultiplexer`가 놓아 버린 플러시 워커

Pinpoint는 비동기 HBase 쓰기에 `HTableMultiplexer`를 사용한다. HBase 2.4.11의 [`HTableMultiplexer.java`](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/client/HTableMultiplexer.java#L105-L135) 생성자를 열어 보면 내부에 `ScheduledExecutorService`를 만들고, 스레드 이름을 `HTableFlushWorker-%d`로 붙인다. 그리고 실제 쓰기가 발생하면 [같은 파일의 쓰기 경로](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/client/HTableMultiplexer.java#L245-L253)에서 `scheduleAtFixedRate`로 주기적 플러시 작업을 등록한다.

문제는 `HTableMultiplexer.close()`에 있었다. 이 메서드는 `getConnection().close()`만 호출하고, 정작 자신이 만든 내부 `executor`는 끄지 않는다. 게다가 수정 전 Pinpoint의 `HBaseAsyncOperationFactory`는 `TableMultiplexerAsyncOperation` 안에서 `HTableMultiplexer`를 생성해 넘기기만 하고 종료 시점에 `close()`를 호출하는 연결 고리도 없었다.

PR #9933에서는 `HBaseAsyncOperationFactory`가 `DisposableBean`을 구현하고 `HTableMultiplexer` 인스턴스를 직접 생성·보관하도록 바꿨다. Spring 빈이 소멸할 때 `hTableMultiplexer.close()`를 부른 뒤, 별도 메서드에서 리플렉션으로 `HTableMultiplexer`의 `executor` 필드를 꺼내 `shutdown()`까지 호출한다.

### 2. `AbstractRpcClient`의 `static` 실행기와 타이머

클라이언트 인스턴스의 `close()`를 챙겨도 끝이 아니었다. HBase 2.4.11의 [`AbstractRpcClient.java`](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/ipc/AbstractRpcClient.java#L93-L102) 상단에는 `static` 필드 두 개가 놓여 있다. 유휴 연결을 치우는 `IDLE_CONN_SWEEPER` 실행기와 RPC 타임아웃을 관리하는 `WHEEL_TIMER`다. 이 `WHEEL_TIMER`는 Netty의 [`HashedWheelTimer`](https://netty.io/4.1/api/io/netty/util/HashedWheelTimer.html)인데, 일단 시작되면 자체 워커 스레드를 돌리며 `stop()`이 호출되기 전까지 멈추지 않는다.

그런데 [`AbstractRpcClient.close()`](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/ipc/AbstractRpcClient.java#L487-L508)는 해당 인스턴스가 등록한 유휴 연결 정리 작업만 취소한다. `IDLE_CONN_SWEEPER`와 `WHEEL_TIMER`는 `static`이므로 개별 RPC 클라이언트가 닫힌다고 함께 내려가지 않는다. 평범한 장기 실행 서버 프로세스에서는 합리적인 설계지만, Job 클래스로더가 반복해서 교체되는 TaskManager 안에서는 그대로 잔존 스레드가 된다.

이를 공통 HBase 커넥션 코드에 직접 하드코딩하는 대신, `commons-hbase`의 `ConnectionFactoryBean`에 선택적으로 주입되는 `HadoopResourceCleanerRegistry` 인터페이스를 끼워 넣었다. HBase 2 Flink 모듈의 `Hbase2HadoopResourceCleanerRegistry`가 이 인터페이스를 구현해 커넥션이 닫힐 때 리플렉션으로 `IDLE_CONN_SWEEPER.shutdown()`과 `WHEEL_TIMER.stop()`을 실행하도록 연결했다.

### 3. Netty 이벤트 루프와 다이렉트 버퍼 아레나

RPC 클라이언트 내부의 Netty I/O 자원도 손봐야 했다. 기본 설정에 맡겨 두면 Netty 이벤트 루프의 수명을 Pinpoint 쪽에서 제어하기 어렵다. `Hbase2HadoopResourceCleanerRegistry`는 직접 만든 `NioEventLoopGroup`(스레드 접두사 `Pinpoint-RPCClient-NioEventLoopGroup`)을 `NettyRpcClientConfigHelper.setEventLoopConfig(...)`로 주입해 두고, 정리 시점에 `shutdownGracefully()`를 호출한다. 다만 `shutdownGracefully()`는 비동기 종료 요청이므로, 메서드가 반환된 순간 모든 작업과 스레드가 즉시 사라졌다고 가정해서는 안 된다.

여기에 더해 `PoolArenaCleaner`도 추가했다. HBase가 셰이딩한 Netty의 `PooledByteBufAllocator.DEFAULT`에서 리플렉션으로 `directArenas` 필드를 꺼내 각 `PoolArena`의 `finalize()`를 직접 호출해 다이렉트 버퍼 청크 해제를 시도하는 코드다.

### 4. `Bootstrap.close()`와 정리 설정의 분리

종료 진입점 자체에도 미묘한 구멍이 있었다. 기존 `TcpSourceFunction.cancel()`은 이렇게 닫고 있었다.

```java
// 수정 전: cancel()이 getInstance()를 먼저 부른다
ApplicationContext applicationContext =
        Bootstrap.getInstance(globalJobParameters.toMap()).getApplicationContext();
if (applicationContext != null) {
    ((ConfigurableApplicationContext) applicationContext).close();
}
```

이미 닫혔거나 초기화되지 않은 상태에서 `cancel()`이 불리면 `getInstance()`가 `Bootstrap`을 새로 만들어 버릴 여지가 있고, `close()` 이후에도 `Bootstrap`의 `static instance` 참조가 그대로 남아 있었다. PR #9933에서는 `Bootstrap.close()`를 따로 두어 기존 `instance`가 있을 때만 `ConfigurableApplicationContext.close()`를 호출하고 마지막에 `instance = null`로 참조를 비웠다.

이어진 [PR #9939](https://github.com/pinpoint-apm/pinpoint/pull/9939/files)에서는 `Hbase2HadoopResourceCleanerRegistry` 빈 선언을 `applicationContext-flink-extend.xml`에서 분리해 `applicationContext-flink-clean.xml`로 빼냈다. 확장 인터셉터 설정 전체를 복제해 덮어쓰지 않고 정리용 빈만 독립적으로 얹기 위해서였다.

## 리플렉션과 `static` 정리가 남기는 찝찝함

PR #9933은 스레드, `static` 타이머, Netty 이벤트 루프, 다이렉트 버퍼 아레나를 한 번에 묶어서 정리했다. 이 점은 정직하게 짚고 넘어가야 한다. 여러 원인을 한 PR에서 동시에 손댔기 때문에, 전체 메모리 증가분 가운데 `HTableFlushWorker`가 몇 퍼센트였고 `WHEEL_TIMER`나 다이렉트 버퍼가 몇 퍼센트였는지 사후에 역산해 단정할 수는 없다.

구현 방식 자체에도 분명한 트레이드오프와 위험이 남아 있다.

| 정리 대상 | PR #9933의 접근 | 남아 있는 위험과 한계 |
| --- | --- | --- |
| `HTableMultiplexer.executor` | 리플렉션으로 private 필드 조회 후 `shutdown()` | HBase 내부 필드명이 바뀌면 조용히 실패(경고 로그만 출력) |
| `AbstractRpcClient` `IDLE_CONN_SWEEPER` / `WHEEL_TIMER` | `static` 필드 리플렉션 조회 후 `shutdown()` / `stop()` | 클래스가 공용 클래스로더에 올라가면 같은 TaskManager의 다른 Job까지 영향 |
| `NioEventLoopGroup` | 커스텀 그룹 주입 후 `shutdownGracefully()` | 비동기 종료라 호출 직후 완전 종료를 보장하지 않음 |
| `PooledByteBufAllocator.DEFAULT` `directArenas` | 리플렉션으로 배열을 꺼내 `arena.finalize()` 직접 호출 | private 필드 의존 + 다른 사용자가 버퍼를 쓰고 있는지 확인하지 않음 |

특히 `static` 필드 정리와 `PoolArena.finalize()` 직접 호출은 클래스로더 배치에 민감하다. `static`의 공유 범위는 JVM 전체가 아니라 그 클래스를 로드한 클래스로더 단위다. HBase 셰이디드 클라이언트가 Job JAR 안에 들어 있고 각 Job이 독립된 `UserCodeClassLoader`로 로드한다면, `static` 타이머를 끄는 영향도 해당 Job 안에 머문다. 반대로 여러 Job이 돌아가는 TaskManager에서 관련 라이브러리가 부모(공용) 클래스로더에 올라가 있다면, Job 하나를 취소하면서 실행한 `clean()`이 살아 있는 다른 Job의 RPC 타이머와 다이렉트 버퍼 풀을 건드리는 사고로 번질 수 있다. `PoolArenaCleaner` 역시 다른 코드가 해당 아레나의 버퍼를 참조하고 있는지 검증하지 않으므로, 단독 Job 전제가 깨지는 환경에서는 그대로 들고 가면 안 되는 코드다.

## 같은 문제를 다시 검증한다면

이 종류의 누수는 "Job을 올렸다가 바로 취소하는" 단순 반복으로는 재현되지 않을 수 있다. `HTableMultiplexer`의 `HTableFlushWorker`에 주기 작업이 걸리는 시점은 생성 직후가 아니라 실제 쓰기가 들어온 뒤이기 때문이다. 따라서 검증할 때는 반드시 **같은 TaskManager 안에서 HBase 쓰기까지 실제로 태운 뒤 Job을 취소하고 재배포하는 사이클**을 여러 번 돌려야 한다.

그다음에 확인할 것은 세 갈래로 나뉜다.

1. **스레드 잔존 여부**: 종료 요청을 보낸 뒤 `shutdownGracefully()`가 마무리될 만큼 충분히 기다렸다가 스레드 덤프를 뜬다. 이전 회차의 `HTableFlushWorker-%d`나 `Pinpoint-RPCClient-NioEventLoopGroup`, Netty 타이머 스레드가 회차 수만큼 늘어나 있지 않은지 본다.
2. **클래스로더 참조 사슬**: 힙 덤프에서 이전 Job의 `UserCodeClassLoader` 인스턴스가 사라졌는지 확인한다. 남아 있다면 추측으로 코드를 고치기 전에 GC 루트에서 클래스로더까지의 최단 참조 경로(Path to GC Roots)부터 뽑아내야 한다.
3. **오프힙과 RSS 추이**: 클래스로더 수가 정상으로 돌아온 뒤에도 다이렉트 버퍼 사용량과 TaskManager 프로세스 RSS가 계속 우상향하는지 따로 본다. Netty 버퍼 풀이 재사용을 위해 쥐고 있는 일정량의 메모리와, 배포 회차에 비례해 끝없이 불어나는 누수는 그래프의 기울기 자체가 다르다.

프로세스를 죽였다 살리는 배포 모델에서는 라이브러리 내부의 `static` 자원이나 닫히지 않는 워커 스레드가 오랫동안 수면 아래 숨어 있는다. Flink처럼 하나의 JVM 안에서 수명이 다른 Job을 여러 번 태우는 환경으로 옮기는 순간, 평소에는 보지 않던 라이브러리 생성자와 `close()` 사이의 비대칭이 곧바로 메모리 그래프로 드러난다. 고치는 코드보다 더 오래 남는 교훈은, 리플렉션으로 억지 정리를 붙였을 때 그 정리가 어느 클래스로더 경계까지 영향을 미치는지 함께 기록해 두는 일이었다.
