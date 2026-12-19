---
title: "Flink Event Time에서 Watermark, Idleness, Allowed Lateness가 맞물리는 방식"
description: "Pinpoint StatStreamingVer2Job의 PR #9934 변경을 출발점으로, 다중 입력 채널에서 bounded out-of-orderness watermark, idleness 전환, allowed lateness가 윈도 발행과 상태 정리 시점을 어떻게 결정하는지 추적한다."
topic: "Pinpoint APM · Flink"
date: 2026-12-19T18:00:00+09:00
order: 1
category: 기술
---

스트리밍 집계 코드를 처음 마주하면 윈도 설정은 꽤 단순해 보인다. 10초짜리 텀블링 윈도를 열고, 데이터가 모이면 합쳐서 저장하면 될 것 같다. 그런데 이벤트 시각(Event Time)을 쓰기 시작하면 "지금이 몇 시인가"라는 질문 자체가 생각보다 까다로워진다. 입력 채널이 여럿일 때 어느 한쪽이 잠깐 조용해지기만 해도 전체 윈도가 멈춰 서고, 늦게 도착한 데이터를 받아 주려다 다운스트림 저장소에 숫자가 두 번 더해지는 일도 벌어진다.

Pinpoint의 애플리케이션 통계 집계 Job인 `StatStreamingVer2Job`을 손보던 [PR #9934](https://github.com/pinpoint-apm/pinpoint/pull/9934/files)(머지 커밋 [`ed4e8a4`](https://github.com/pinpoint-apm/pinpoint/blob/ed4e8a454b510e28220f4a488bfa7085585b24dc/pom.xml), Apache Flink `1.14.2` 기준)에서도 이 시간 축을 다시 들여다봐야 했다.

## Pinpoint `StatStreamingVer2Job`에서 바뀐 것

변경 전 `StatStreamingVer2Job`은 `WatermarkStrategy.forMonotonousTimestamps()`만 걸고 있었다. 타임스탬프가 단조 증가한다는 전제이고, 유휴 채널 처리도 없었다. 윈도 크기(`10000ms`)와 허용 지연(`45000ms`)은 [`ApplicationStatBoWindow.java`](https://github.com/pinpoint-apm/pinpoint/blob/ed4e8a454b510e28220f4a488bfa7085585b24dc/flink/src/main/java/com/navercorp/pinpoint/flink/function/ApplicationStatBoWindow.java)의 상수로 고정되어 있었다.

PR #9934에서는 파이프라인을 아래처럼 정리했다.

```java
env
        .addSource(bootstrap.getTcpSourceFunction()).name("TcpSourceFunction")
        .flatMap(bootstrap.getTbaseFlatMapper()).name("TBaseFlatMapper")
        .filter(el -> el.f1 instanceof JoinApplicationStatBo).name("OnlyJoinApplicationStatBo")
        .assignTimestampsAndWatermarks(WatermarkStrategy
                .<Tuple3<String, JoinStatBo, Long>>forBoundedOutOfOrderness(flowParams.getOutOfOrderness())
                .withIdleness(flowParams.getIdleness())
                .withTimestampAssigner((el, t) -> el.f2))
        .keyBy(el -> el.f0)
        .window(TumblingEventTimeWindows.of(flowParams.getWindowSize()))
        .allowedLateness(flowParams.getAllowedLateness())
        .apply(new ApplicationStatBoWindow()).name("ApplicationStatBoWindow")
        .addSink(bootstrap.getStatisticsDao()).name("StatisticsDao");
```

바뀐 지점은 크게 세 가지다. 첫째, 튜플의 세 번째 필드 `f2`를 이벤트 시각으로 뽑으면서 `forBoundedOutOfOrderness()`와 `withIdleness()`를 조합했다. 둘째, 순서 뒤바뀜 허용 폭(`pinpoint.flink.outOfOrdernessMillis`), 유휴 판정 시간(`idlenessMillis`), 윈도 크기(`windowSizeMillis`), 늦은 데이터 허용 기간(`allowedLatenessMillis`)을 모두 실행 인자로 뺐다. 셋째, 소스·플랫맵·필터·윈도·싱크 연산자마다 명시적인 이름을 붙여 Flink UI에서 병목과 워터마크 진행을 바로 알아볼 수 있게 했다.

한 가지 짚어 둘 점은 머지 시점의 기본값이다.

| 파라미터 | Pinpoint PR #9934 기본값 |
| --- | --- |
| `outOfOrdernessMillis` | `0ms` |
| `idlenessMillis` | `10000ms` (10초) |
| `windowSizeMillis` | `10000ms` (10초) |
| `allowedLatenessMillis` | `45000ms` (45초) |

API는 `forBoundedOutOfOrderness`로 바꿨지만, 실행 인자를 따로 주지 않으면 기본 `outOfOrderness`는 `0ms`다. 즉 코드만 보고 "순서 뒤바뀜을 알아서 몇 초쯤 버퍼링해 주겠지"라고 넘겨짚으면 안 되고, 실제 배포 인자까지 같이 봐야 한다.

## Watermark가 움직이는 규칙과 유휴 채널의 함정

Flink에서 Processing Time은 연산자가 돌고 있는 머신의 벽시계이고, Event Time은 레코드 안에 찍혀 있는 타임스탬프(`f2`)다. Event Time 기반 윈도는 벽시계가 아니라 **워터마크(Watermark)**를 보고 닫힌다. "이제 이 시각 이전의 이벤트는 대체로 다 왔다고 본다"는 신호가 워터마크다.

Flink 1.14.2의 [`BoundedOutOfOrdernessWatermarks.java`](https://github.com/apache/flink/blob/release-1.14.2/flink-core/src/main/java/org/apache/flink/api/common/eventtime/BoundedOutOfOrdernessWatermarks.java)를 보면 계산식이 의외로 소박하다. 각 입력 채널은 지금까지 본 가장 큰 타임스탬프(`maxTimestamp`)를 기억하고 있다가, 주기적으로 아래 값을 워터마크로 내보낸다.

```text
channelWatermark = maxTimestampSeen - outOfOrderness - 1ms
```

여기서 과거 시각의 레코드가 끼어들어도 `maxTimestampSeen`은 줄어들지 않는다. 워터마크는 단조 증가만 할 뿐 뒤로 가지 않는다([Flink 1.14 Watermark 공식 문서](https://nightlies.apache.org/flink/flink-docs-release-1.14/docs/dev/datastream/event-time/generating_watermarks/)).

진짜 재미있는 지점은 입력 채널이 두 개 이상 모이는 다운스트림 연산자에서 시작된다. [`StatusWatermarkValve.java`](https://github.com/apache/flink/blob/release-1.14.2/flink-streaming-java/src/main/java/org/apache/flink/streaming/runtime/watermarkstatus/StatusWatermarkValve.java)는 **활성(active) 상태인 입력 채널들의 워터마크 중 최솟값(`min`)**을 연산자의 워터마크로 채택한다. 빠른 채널만 보고 윈도를 미리 닫아 버리면 느린 채널의 정상 데이터가 줄줄이 늦은 데이터로 취급되기 때문이다.

```text
Channel A (active) : wm = 11.999s ──┐
                                    ├──▶ min(active) = 4.999s  (B가 막고 있음)
Channel B (active) : wm =  4.999s ──┘

Channel A (active) : wm = 11.999s ──┐
                                    ├──▶ min(active) = 11.999s (B 제외 후 전진)
Channel B (IDLE)   : (excluded)   ──┘
```

문제는 어느 한 채널에 트래픽이 뚝 끊겼을 때 생긴다. 채널 B가 아무 레코드도 받지 못하면 B의 워터마크는 `4.999s`에 얼어붙고, `min` 계산 때문에 채널 A가 아무리 최신 데이터를 쏟아내도 연산자 워터마크가 움직이지 않는다. `withIdleness()`는 이 교착을 풀기 위한 장치다. 지정한 시간 동안 새 레코드가 없는 채널을 유휴(idle) 상태로 표시하면 `StatusWatermarkValve`가 그 채널을 `min` 계산에서 빼 준다. 그러면 나머지 활성 채널들의 워터마크만으로 윈도가 정상적으로 닫힌다.

그렇다면 쉬고 있던 채널 B가 나중에 다시 살아나면 어떻게 될까? B에서 들어온 레코드 자체는 즉시 연산자로 전달된다. 다만 B의 워터마크가 이미 출력된 연산자 워터마크보다 뒤처져 있다면, B는 곧바로 `min` 계산에 다시 끼어들지 못한다. 연산자 워터마크가 뒤로 후퇴할 수 없기 때문이다. B의 워터마크가 이미 내보낸 연산자 워터마크 이상으로 따라잡는 순간 비로소 `min` 계산에 재합류한다.

한 가지 더 놓치기 쉬운 극단 조건이 있다. **모든 입력 채널이 유휴 상태가 되는 경우**다. 이때 `StatusWatermarkValve`는 마지막으로 관측된 채널 워터마크들 가운데 최댓값을 한 번 내보낼 수는 있지만, 그 이후로는 벽시계가 몇 분, 몇 시간이 흘러도 새 입력 없이는 워터마크가 더 전진하지 않는다. 이미 열려 있던 다음 윈도에 데이터가 들어 있더라도, 추가 이벤트가 워터마크를 밀어 주지 않으면 첫 결과조차 발행되지 않는다.

## 숫자 하나로 따라가 보는 타임라인

추상적인 규칙만 읽으면 경계값에서 꼭 헷갈린다. PR #9934의 실제 기본값(`outOfOrderness = 0ms`, `allowedLateness = 45s`)과는 별개로, 동작을 한눈에 확인하기 위한 **설명용 가상 예제**를 하나 놓아 보자.

기준 시각은 `12:00:00`이고, 입력 채널은 A와 B 두 개다. 설정은 아래처럼 가정한다.

- 텀블링 윈도: 10초 — 첫 윈도는 `[0.000, 10.000)`이며 마지막 허용 타임스탬프(`maxTimestamp`)는 `9.999s`다.
- `outOfOrderness = 2s`
- `idleness = 10s` (주기적 검사 시점에 감지된다고 가정)
- `allowedLateness = 5s` — 따라서 첫 윈도의 상태 정리(purge) 기준 시각은 `9.999 + 5.000 = 14.999s`다.

| 벽시계 | 입력 이벤트 / 상태 변화 | 채널 A wm | 채널 B wm | 연산자 wm | `[0, 10)` 윈도에 일어나는 일 |
| --- | --- | --- | --- | --- | --- |
| `t=09s` | A(`8.000`), B(`7.000`) 도착 | `5.999s` | `4.999s` | `4.999s` | 데이터 적재 중 |
| `t=15s` | A(`14.000`) 도착, B 침묵 | `11.999s` | `4.999s` | `4.999s` | B 때문에 연산자 wm 정체 |
| `t=16s` | A(`13.000`) 도착(역순) | `11.999s` | `4.999s` | `4.999s` | A의 max는 `14.000` 유지 |
| `t=20s` | B가 유휴(`IDLE`)로 판정 | `11.999s` | (제외) | **`11.999s`** | `11.999 >= 9.999` → **첫 집계 발행** |
| `t=21s` | B 재개, `8.500` 도착 | `11.999s` | `6.499s`(미합류) | `11.999s` | `11.999 <= 14.999` → 상태 생존, **재집계 발행** |
| `t=22s` | B(`14.000`) 도착 | `11.999s` | `11.999s`(재합류) | `11.999s` | B가 `min` 계산에 다시 합류 |
| `t=25s` | A(`17.000`), B(`17.000`) 도착 | `14.999s` | `14.999s` | **`14.999s`** | `9.999 + 5.000` 도달 → **윈도 상태 정리(purge)** |
| `t=26s` | B(`9.000`) 도착 | `14.999s` | `14.999s` | `14.999s` | 상태가 이미 정리되어 **반영 불가(폐기)** |
| `t=37s` | A·B 모두 유휴 판정 | `14.999s` | `14.999s` | `14.999s` | 추가 전진 없음; `[10, 20)` 데이터는 미발행 대기 |

이 표에서 눈여겨볼 대목은 세 곳이다.

먼저 `t=20s`와 `t=21s` 사이다. `t=20s`에 B가 유휴로 빠지자마자 연산자 워터마크가 `11.999s`로 뛰었고, 첫 윈도 `[0, 10)`은 그 즉시 결과를 한 번 내보냈다. 그리고 1초 뒤인 `t=21s`에 B가 `8.500`짜리 늦은 레코드를 들고 돌아왔다. 이미 첫 결과가 나갔지만 연산자 워터마크(`11.999s`)가 상태 정리 시각(`14.999s`)을 넘지 않았기 때문에, `[0, 10)` 윈도의 상태는 아직 살아 있다. Flink는 이 레코드를 기존 상태에 반영한 뒤 **같은 윈도에 대해 결과를 한 번 더 내보낸다**.

다음은 `t=25s`와 `t=26s`다. 양쪽 채널이 `17.000`을 넘기면서 연산자 워터마크가 `14.999s`에 닿는 순간, `[0, 10)` 윈도의 상태는 완전히 지워진다. 1초 뒤에 들어온 `9.000`은 더 이상 이 윈도에 얹힐 곳이 없다. 별도의 side output을 걸어 두지 않았다면 조용히 버려진다.

마지막은 `t=37s`다. `[10, 20)` 윈도 안에는 앞서 들어온 `13.000`, `14.000`, `17.000` 데이터가 분명히 들어 있다. 그래도 A와 B가 둘 다 유휴 상태에 들어가고 워터마크가 `14.999s`에 멈춰 있으면, `[10, 20)`의 마감 시각인 `19.999s`에 도달할 방법이 없다. 새 데이터가 들어오지 않는 한 `[10, 20)`은 벽시계가 아무리 흘러도 열리지 않는다.

## `allowedLateness`에 대해 자주 생기는 오해

운영 회의나 코드 리뷰에서 가장 자주 엇갈리는 개념이 `allowedLateness`다([Flink 1.14 Allowed Lateness 문서](https://nightlies.apache.org/flink/flink-docs-release-1.14/docs/dev/datastream/operators/windows/#allowed-lateness)).

`allowedLateness`를 45초로 잡았다고 해서 **첫 결과 발행이 45초 늦어지는 것은 아니다**. 첫 결과는 언제나 연산자 워터마크가 `window.maxTimestamp()`에 도달하는 순간 곧바로 발행된다. 첫 발행을 의도적으로 늦춰 순서 뒤바뀜을 흡수하는 손잡이는 `outOfOrderness`다. `allowedLateness`가 늘리는 것은 첫 발행 시각이 아니라, 첫 발행이 끝난 뒤에도 윈도 상태를 메모리에 붙잡고 늦은 레코드를 받아 **재발행**할 수 있는 수명(`window.maxTimestamp() + allowedLateness`)이다.

이 차이는 다운스트림 저장소를 설계할 때 치명적인 결과로 이어진다. `allowedLateness`가 0보다 크다면, 같은 키와 같은 시간 구간의 윈도 결과가 싱크로 여러 번 내려올 수 있다. 만약 다운스트림 소비자가 "방금 들어온 집계 결과는 새 윈도 값이니 기존 합계에 더하자"고 처리하면, 늦은 레코드가 한 건 들어올 때마다 그 윈도의 수치가 통째로 중복 가산된다. 따라서 싱크 쪽은 동일 윈도 키에 대한 재발행 결과를 누적이 아니라 **덮어쓰기(upsert)나 멱등 갱신**으로 받아들이도록 설계해야 한다.

`outOfOrderness`, `idleness`, `allowedLateness`는 각각 별개의 옵션처럼 보이지만 결국 한 축 위에서 줄다리기를 한다. `outOfOrderness`를 키우면 첫 결과가 깔끔해지는 대신 지연이 늘고, `idleness`를 너무 짧게 잡으면 잠깐 뜸했던 채널이 성급하게 제외되어 재발행이 잦아지며, `allowedLateness`를 길게 두면 늦은 데이터를 더 건지는 대신 상태 유지 비용과 재발행 처리 부담을 떠안는다. 시간 창이 닫힌 뒤에 뒤늦게 도착하는 타임스탬프를 시스템 바깥의 다른 도메인에서는 어떻게 다루게 되는지는 후속 글인 [늦게 도착하는 타임스탬프 이야기](/posts/late-stamp-visits/)에서도 이어서 다룬다.
