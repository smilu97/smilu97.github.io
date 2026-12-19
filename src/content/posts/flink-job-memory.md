---
title: Flink Job을 재배포할 때마다 메모리가 증가했던 이유
description: Pinpoint의 HBase 2 전환 과정에서 Job을 취소한 뒤에도 남는 작업을 따라가며, 연결을 닫는 코드가 어디까지 책임지는지 확인했습니다.
topic: Pinpoint APM · Flink
date: 2026-12-19T17:23:06+09:00
---

HBase에 데이터를 쓰는 코드를 고쳤으니 Flink Job을 내렸다가 다시 올린다. 처리해야 하는 데이터가 늘어난 것도 아닌데 이걸 반복할수록 메모리가 늘어난다. 그러면 Job을 내릴 때 뭔가를 안 닫았나 싶어서 `cancel()`을 찾아본다.

~~~java
ApplicationContext applicationContext =
    Bootstrap.getInstance(globalJobParameters.toMap()).getApplicationContext();
if (applicationContext != null) {
    ((ConfigurableApplicationContext) applicationContext).close();
}
~~~

[수정 전의 TcpSourceFunction](https://github.com/pinpoint-apm/pinpoint/pull/9933/files)이다. 이미 닫고 있었다.

## Job이 끝날 때 같이 끝나는 것

Pinpoint에서 HBase 2로 전환하는 과정에 있었던 일이다. [이슈 #9922](https://github.com/pinpoint-apm/pinpoint/issues/9922)에는 `hbase-shaded-client` 의존성 문제와 자원 회수 문제가 같이 적혀 있다. 의존성을 맞춰서 새 Job을 실행할 수 있게 해도, 전에 돌던 Job이 쓰던 메모리가 어떻게 됐는지는 여전히 알 수 없다.

서버를 내리고 새 프로세스를 띄우는 배포였다면 스레드 하나를 안 껐더라도 다음 배포에서 그 스레드를 다시 볼 일은 없다. 그런데 여기서는 TaskManager 프로세스가 계속 살아 있는 채로 그 안에서 실행하던 코드를 갈아 끼운다.

예를 들어 Job의 클래스 로더로 읽어 들인 클래스의 인스턴스가 주기적으로 실행할 작업으로 등록됐다고 하자. 작업을 실행하는 스레드가 계속 살아 있고 그 작업을 참조하고 있으면, 애플리케이션에서 작업에 대한 참조를 다 지워도 소용이 없다.

<figure class="flow">
<figcaption>Job 취소 뒤 힙 덤프에서 찾아볼 참조 경로의 예</figcaption>
<ol>
<li>살아 있는 실행기 스레드</li>
<li>대기열에 남은 주기 작업과 그 인스턴스</li>
<li>작업의 클래스와 이를 정의한 Job 클래스 로더</li>
</ol>
</figure>

[Flink의 클래스 로딩 문서](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/debugging/debugging_classloading/)에도 이 경우가 나온다. 스레드 자체가 차지하는 메모리보다, 이 스레드 덕분에 이전 버전의 클래스들이 계속 살아 있을 수 있다는 게 더 골치 아프다. 물론 실제로 어느 객체가 로더를 붙잡았는지는 해당 시점의 참조 경로를 봐야 한다.

## close를 하나 더 호출해도 남는 스레드

구체적으로 하나만 따라가 보자. 당시 사용한 [HBase 2.4.11의 HTableMultiplexer](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/client/HTableMultiplexer.java#L105-L135)는 생성자에서 `ScheduledExecutorService`를 만든다. 스레드 이름도 친절하게 `HTableFlushWorker-%d`로 붙여 놓았다. [쓰기를 처리할 때](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/client/HTableMultiplexer.java#L245-L253) 여기에 `scheduleAtFixedRate`로 작업을 등록한다.

이 클래스의 `close()`는 짧아서 전문을 가져왔다.

~~~java
public synchronized void close() throws IOException {
  if (!getConnection().isClosed()) {
    getConnection().close();
  }
}
~~~

딱 커넥션만 닫는다. 다시 보니 주석에도 커넥션을 닫는다고 정확하게 쓰여 있다. 생성자에서 직접 만든 실행기는 어떻게 할지가 빠져 있다. 스레드가 데몬이라는 것도 여기서는 별로 도움이 안 된다. JVM이 종료할 수는 있는데 우리가 기다리는 동안 JVM은 종료할 생각이 없다.

[PR #9933](https://github.com/pinpoint-apm/pinpoint/pull/9933/files)에서는 `HBaseAsyncOperationFactory`가 직접 multiplexer를 만들어 보관하고 Spring 빈이 소멸할 때 닫도록 했다. 그리고 별도로 내부 `executor`를 리플렉션으로 꺼내 `shutdown()`을 호출했다. 이 두 작업을 굳이 메서드 두 개로 나눈 이유다.

## 같은 프로세스 안에서 누가 공유하고 있나

다른 것도 비슷했다. [AbstractRpcClient.close()](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/ipc/AbstractRpcClient.java#L487-L508)는 유휴 연결을 청소하는 작업을 취소한다. 그런데 [그 작업을 실행하는 실행기와 타이머](https://github.com/apache/hbase/blob/7e672a0da0586e6b7449310815182695bc6ae193/hbase-client/src/main/java/org/apache/hadoop/hbase/ipc/AbstractRpcClient.java#L93-L102)는 static이다. 클라이언트 하나를 닫을 때마다 이걸 꺼 버리면 같은 클래스를 쓰는 다른 클라이언트는 어떻게 될까?

그래서 공통 커넥션 코드에는 정리할 객체를 선택적으로 주입받는 자리를 두고, HBase 2용 Flink 설정에서 정리할 대상을 지정했다. 여기서 한 일은 각각 성격이 조금 다르다.

- **주기 작업과 타이머**. `IDLE_CONN_SWEEPER`에는 `shutdown()`을, `WHEEL_TIMER`에는 `stop()`을 호출했다. [Netty의 HashedWheelTimer](https://netty.io/4.1/api/io/netty/util/HashedWheelTimer.html)는 시작하면 자체 스레드를 사용한다.
- **네트워크 입출력**. 직접 만든 `NioEventLoopGroup`을 RPC 클라이언트에 넘기고 정리할 때 `shutdownGracefully()`를 호출했다. 종료를 요청한 시점에 모든 작업이 끝났다고 볼 수는 없다.
- **버퍼**. 당시에는 Netty 기본 할당기의 direct arena들을 찾아 `finalize()`까지 직접 호출했다. 힙에서 클래스 로더가 회수되는 것과 힙 밖에 확보해 둔 버퍼의 메모리가 줄어드는 것은 따로 봐야 한다.

마지막 코드는 특히 다시 쓰기 꺼려진다. private 필드 이름에 의존하고, 다른 사용자가 버퍼를 쓰고 있는지 확인해 주지도 않는다. static 필드의 공유 범위도 해당 클래스를 어느 클래스 로더가 정의했느냐에 따라 달라진다. 공용 클래스 로더에 라이브러리를 올려놓고 Job 하나를 내릴 때마다 이 코드를 실행하면 다른 Job까지 영향을 받을 수 있다.

## 다음 배포에서 확인할 것

처음의 `cancel()`도 바뀌었다. 정리하려고 `getInstance()`부터 호출하는 대신 `Bootstrap.close()`가 기존 인스턴스가 있는지 확인하고 컨텍스트를 닫은 다음 인스턴스 참조를 비운다. [후속 PR #9939](https://github.com/pinpoint-apm/pinpoint/pull/9939/files)에서는 정리용 빈 설정을 `applicationContext-flink-clean.xml`로 분리했다.

지금 다시 검증한다면 빈 Job을 올렸다 내리는 것만으로는 부족하다. 아까 본 flush worker가 실제로 등록되도록 HBase에 쓰기까지 한 뒤 취소해야 한다. 같은 TaskManager에서 이 과정을 반복하면서 세 가지를 대조해 볼 것 같다.

1. 종료 요청 뒤 충분히 기다려도 이전 회차의 flush worker와 이벤트 루프가 남아 있는가?
2. 이전 Job의 클래스 로더가 여전히 살아 있다면 GC 루트에서 그 로더까지 어떤 참조가 이어지는가?
3. 로더 수가 원래대로 돌아온 다음에도 direct buffer 사용량이나 프로세스 메모리가 계속 늘어나는가?

두 번째까지 해결됐는데 세 번째가 남았다면 그때는 버퍼 풀의 재사용과 실제 사용 중인 메모리부터 구분해야 한다. 당시 변경은 여러 자원을 한꺼번에 정리했다. 각각이 증가분의 몇 퍼센트를 차지했는지까지 이 diff로 역산할 수는 없다.

이후로는 `close()`가 보이면 생성자를 같이 보는 편이 좋겠다고 생각한다. 이 경우에는 둘이 불과 열몇 줄 떨어져 있었다.
