---
title: "Flink Event Time에서 Watermark, Idleness, Allowed Lateness가 맞물리는 방식"
description: "Pinpoint StatStreamingVer2Job의 PR #9934 변경을 출발점으로, 다중 입력 채널에서 bounded out-of-orderness watermark, idleness 전환, allowed lateness가 윈도 발행과 상태 정리 시점을 어떻게 결정하는지 추적한다."
topic: "Pinpoint APM · Flink"
date: 2026-12-19T18:00:00+09:00
order: 1
category: 기술
---

Event Time 기반 스트리밍 집계에서는 윈도 크기 설정만으로 동작이 결정되지 않는다. 입력 채널이 여러 개일 때 한 채널만 유휴 상태가 되어도 전체 윈도 진행이 멈출 수 있고, 늦게 도착한 데이터를 허용하면 같은 윈도 결과가 여러 번 발행되어 다운스트림 집계가 중복 가산될 수 있다.

이 글은 Pinpoint의 애플리케이션 통계 집계 Job인 `StatStreamingVer2Job`의 [PR #9934](https://github.com/pinpoint-apm/pinpoint/pull/9934/files)(머지 커밋 [`ed4e8a4`](https://github.com/pinpoint-apm/pinpoint/blob/ed4e8a454b510e28220f4a488bfa7085585b24dc/pom.xml), Apache Flink `1.14.2` 기준) 변경을 바탕으로, 다중 입력 채널에서 워터마크(Watermark), 유휴 판정(`withIdleness`), 지연 허용(`allowedLateness`)이 맞물리는 동작을 정리한다.

## Pinpoint `StatStreamingVer2Job` 변경 내용

변경 전 `StatStreamingVer2Job`은 `WatermarkStrategy.forMonotonousTimestamps()`만 사용해 타임스탬프 단조 증가를 전제했고, 유휴 채널 처리가 없었다. 윈도 크기(`10000ms`)와 허용 지연(`45000ms`)도 [`ApplicationStatBoWindow.java`](https://github.com/pinpoint-apm/pinpoint/blob/ed4e8a454b510e28220f4a488bfa7085585b24dc/flink/src/main/java/com/navercorp/pinpoint/flink/function/ApplicationStatBoWindow.java)에 상수로 고정되어 있었다.

PR #9934에서 파이프라인은 다음과 같이 변경되었다.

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

주요 변경 사항은 세 가지다.

1. 튜플 세 번째 필드 `f2`를 이벤트 시각으로 지정하면서 `forBoundedOutOfOrderness()`와 `withIdleness()`를 조합했다.
2. `pinpoint.flink.outOfOrdernessMillis`, `idlenessMillis`, `windowSizeMillis`, `allowedLatenessMillis`를 실행 인자로 분리했다.
3. 소스·플랫맵·필터·윈도·싱크 연산자에 명시적 이름을 부여해 Flink UI에서 병목과 워터마크 진행 상태를 식별할 수 있게 했다.

머지 시점 기본값은 다음과 같다.

| 파라미터 | Pinpoint PR #9934 기본값 |
| --- | --- |
| `outOfOrdernessMillis` | `0ms` |
| `idlenessMillis` | `10000ms` (10초) |
| `windowSizeMillis` | `10000ms` (10초) |
| `allowedLatenessMillis` | `45000ms` (45초) |

API는 `forBoundedOutOfOrderness`로 바뀌었지만 실행 인자를 별도로 주지 않으면 기본 `outOfOrderness`는 `0ms`다. 따라서 코드만 보고 순서 뒤바뀜 버퍼링이 자동 적용된다고 가정해서는 안 되며 실제 배포 인자를 함께 확인해야 한다.

## Watermark 계산 규칙과 유휴 채널(Idleness) 동작

Flink에서 Processing Time은 연산자 머신의 벽시계이고, Event Time은 레코드에 포함된 타임스탬프(`f2`)다. Event Time 윈도는 벽시계가 아니라 워터마크가 윈도 마감 시각에 도달할 때 발행된다.

Flink 1.14.2 [`BoundedOutOfOrdernessWatermarks.java`](https://github.com/apache/flink/blob/release-1.14.2/flink-core/src/main/java/org/apache/flink/api/common/eventtime/BoundedOutOfOrdernessWatermarks.java)에서 각 입력 채널은 지금까지 관측한 최대 타임스탬프(`maxTimestamp`)를 유지하며 주기적으로 아래 워터마크를 방출한다.

```text
channelWatermark = maxTimestampSeen - outOfOrderness - 1ms
```

과거 시각 레코드가 들어와도 `maxTimestampSeen`은 줄어들지 않으므로 워터마크는 단조 증가한다([Flink 1.14 Watermark 문서](https://nightlies.apache.org/flink/flink-docs-release-1.14/docs/dev/datastream/event-time/generating_watermarks/)).

다중 입력 채널이 합류하는 다운스트림 연산자에서는 [`StatusWatermarkValve.java`](https://github.com/apache/flink/blob/release-1.14.2/flink-streaming-java/src/main/java/org/apache/flink/streaming/runtime/watermarkstatus/StatusWatermarkValve.java)가 활성(active) 상태인 입력 채널 워터마크들의 최솟값(`min`)을 연산자 워터마크로 선택한다. 빠른 채널 기준으로 윈도를 먼저 닫으면 느린 채널의 정상 데이터가 지연 데이터로 분류되기 때문이다.

```text
Channel A (active) : wm = 11.999s ──┐
                                    ├──▶ min(active) = 4.999s  (B가 막고 있음)
Channel B (active) : wm =  4.999s ──┘

Channel A (active) : wm = 11.999s ──┐
                                    ├──▶ min(active) = 11.999s (B 제외 후 전진)
Channel B (IDLE)   : (excluded)   ──┘
```

어느 한 채널에 입력이 끊기면 그 채널 워터마크가 고정되어 다른 채널에 최신 데이터가 계속 들어와도 전체 연산자 워터마크가 전진하지 못한다. `withIdleness()`는 지정 시간 동안 새 레코드가 없는 채널을 유휴(`IDLE`)로 전환해 `StatusWatermarkValve`의 `min` 계산에서 제외함으로써 워터마크 정체를 해소한다.

유휴 상태였던 채널 B에 레코드가 다시 도착하면 레코드 자체는 즉시 연산자로 전달된다. 다만 B의 워터마크가 이미 방출된 연산자 워터마크보다 낮다면 연산자 워터마크를 후퇴시킬 수 없으므로, B의 워터마크가 현재 연산자 워터마크 이상으로 따라잡을 때까지 `min` 계산에 재합류하지 않는다.

모든 입력 채널이 유휴 상태가 되는 극단 조건도 주의해야 한다. 이때 `StatusWatermarkValve`는 마지막으로 관측된 채널 워터마크 중 최댓값을 한 번 방출할 수 있지만, 이후 새 입력이 들어오지 않는 한 벽시계가 아무리 흘러도 워터마크는 더 전진하지 않는다. 따라서 이미 데이터가 적재된 다음 윈도라도 후속 이벤트가 워터마크를 밀어 주지 않으면 첫 결과조차 발행되지 않는다.

## 가상 타임라인으로 보는 워터마크·유휴·지연 허용 동작

경계값 동작을 확인하기 위해 PR #9934 기본값(`outOfOrderness = 0ms`, `allowedLateness = 45s`)과 별도로 설명용 가상 예제를 가정한다. 기준 시각은 `12:00:00`, 입력 채널은 A·B 두 개이며 설정은 다음과 같다.

- 텀블링 윈도: 10초 — 첫 윈도는 `[0.000, 10.000)`이며 마지막 허용 타임스탬프(`maxTimestamp`)는 `9.999s`다.
- `outOfOrderness = 2s`
- `idleness = 10s` (주기적 검사 시점에 감지된다고 가정)
- `allowedLateness = 5s` — 첫 윈도 상태 정리(purge) 시각은 `9.999 + 5.000 = 14.999s`다.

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

타임라인에서 확인할 핵심 구간은 세 곳이다.

1. **`t=20s` ~ `t=21s` (유휴 해제와 재발행)**: `t=20s`에 B가 유휴로 제외되면서 연산자 워터마크가 `11.999s`로 전진해 `[0, 10)` 첫 집계가 발행된다. `t=21s`에 B가 `8.500` 레코드를 보내면 연산자 워터마크(`11.999s`)가 상태 정리 시각(`14.999s`) 이하이므로 `[0, 10)` 상태가 유지되어 있고, Flink는 이를 반영해 같은 윈도 결과를 다시 발행한다.
2. **`t=25s` ~ `t=26s` (상태 정리와 폐기)**: 연산자 워터마크가 `14.999s`에 도달하면 `[0, 10)` 상태가 정리된다. `t=26s`에 도착한 `9.000`은 반영할 상태가 없으므로 별도 side output을 설정하지 않으면 폐기된다.
3. **`t=37s` (전체 채널 유휴)**: `[10, 20)`에 `13.000`, `14.000`, `17.000` 데이터가 들어 있어도 두 채널이 모두 유휴가 되어 워터마크가 `14.999s`에 멈추면 마감 시각 `19.999s`에 도달하지 못해 발행되지 않는다.

## `allowedLateness`의 실제 역할과 싱크 멱등성 요구

`allowedLateness`는 자주 오해되는 설정이다([Flink 1.14 Allowed Lateness 문서](https://nightlies.apache.org/flink/flink-docs-release-1.14/docs/dev/datastream/operators/windows/#allowed-lateness)).

`allowedLateness`를 45초로 설정해도 첫 결과 발행이 45초 늦어지지 않는다. 첫 결과는 연산자 워터마크가 `window.maxTimestamp()`에 도달하는 즉시 발행된다. 첫 발행을 늦춰 순서 뒤바뀜을 흡수하는 설정은 `outOfOrderness`이며, `allowedLateness`는 첫 발행 이후에도 윈도 상태를 유지하면서 늦은 레코드를 반영해 재발행할 수 있는 기간(`window.maxTimestamp() + allowedLateness`)을 늘린다.

따라서 `allowedLateness > 0`이면 같은 키와 같은 시간 윈도의 집계 결과가 싱크로 여러 번 전달될 수 있다. 다운스트림 저장소가 수신 결과를 기존 합계에 단순 누적(add)하면 재발행마다 윈도 수치가 중복 가산된다. 싱크는 동일 윈도 키의 재발행 결과를 덮어쓰기(upsert)나 멱등 갱신으로 처리해야 한다.

## 정리

`outOfOrderness`, `idleness`, `allowedLateness`는 서로 독립된 옵션이 아니라 지연·정확도·상태 비용 사이의 트레이드오프를 함께 결정한다.

- `outOfOrderness`를 키우면 첫 발행의 순서 정확도가 높아지는 대신 발행 지연이 늘어난다.
- `idleness`를 너무 짧게 잡으면 일시적으로 뜸한 채널이 성급히 제외되어 재발행이 잦아지고, 모든 채널이 유휴이면 새 입력 없이는 워터마크가 전진하지 않는다.
- `allowedLateness`를 늘리면 늦은 데이터를 더 반영할 수 있지만 상태 유지 메모리와 재발행 처리 비용이 증가하며, 싱크의 멱등 갱신(upsert)이 전제되어야 한다.

윈도 마감 이후 늦게 도착하는 타임스탬프를 오프라인 서비스 도메인에서 다루는 방식은 후속 글 [늦게 도착하는 타임스탬프 이야기](/posts/late-stamp-visits/)에서 이어서 다룬다.
