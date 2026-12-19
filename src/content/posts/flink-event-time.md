---
title: 데이터가 들어오지 않으면 시간도 멈춘다 — Flink의 Event Time
description: Pinpoint의 Flink 변경을 출발점으로, 두 입력의 watermark를 계산해 보고 늦은 데이터가 언제까지 집계에 들어가는지 살펴봅니다.
topic: Pinpoint APM · Flink
date: 2026-12-19T18:00:00+09:00
order: 1
---

10초치 통계를 모으기로 했는데 벽시계로는 이미 10초가 지났다. 한 입력에서는 다음 구간의 데이터도 한참 들어왔다. 그런데 집계 결과는 아직 안 나온다. Flink에 “10초마다”라고 써 놓고 정작 어느 시계의 10초인지 빼놓으면 생기는 일이다.

## Pinpoint에서 바꾼 것

제가 올린 PR #9934는 애플리케이션 통계를 집계하는 `StatStreamingVer2Job`을 수정했다. 기존에는 타임스탬프가 순서대로 증가한다고 보는 `forMonotonousTimestamps()`를 썼다. 변경 뒤에는 튜플의 세 번째 값인 `f2`를 이벤트 시각으로 꺼내고, `forBoundedOutOfOrderness()`에 `withIdleness()`를 붙였다. 순서 뒤바뀜 허용 폭, 유휴 판정 시간, 윈도 크기, 늦은 데이터 허용 기간을 실행 인자로 받도록 했고, 소스와 필터, 윈도 연산 등에도 이름을 붙였다. [Pinpoint PR #9934의 diff](https://github.com/pinpoint-apm/pinpoint/pull/9934/files)

머지 시점의 Flink는 1.14.2다. PR의 기본값은 순서 뒤바뀜 0ms, 유휴 판정 10초, 윈도 10초, 늦은 데이터 허용 45초였다. 순서 뒤바뀜을 허용하는 API를 썼어도 기본 설정에서 그 폭은 0이다. 아래에서는 두 설정의 역할을 눈으로 확인할 수 있게 순서 뒤바뀜 폭을 2초, 늦은 데이터 허용 기간을 5초로 가정한다. 표의 입력과 시각도 설명을 위해 만든 것이다. [당시 Pinpoint 의존성](https://github.com/pinpoint-apm/pinpoint/blob/ed4e8a454b510e28220f4a488bfa7085585b24dc/pom.xml) · [윈도와 허용 기간의 기본값](https://github.com/pinpoint-apm/pinpoint/blob/ed4e8a454b510e28220f4a488bfa7085585b24dc/flink/src/main/java/com/navercorp/pinpoint/flink/function/ApplicationStatBoWindow.java)

## 두 입력의 시계가 다를 때

이벤트에 찍힌 시각이 **event time**이다. 데이터를 처리하는 머신의 시계는 **processing time**이다. 예를 들어 12:00:07에 기록된 통계를 Flink가 12:00:09에 처리하면, event time으로 나눈 통계에서는 07초의 기록으로 들어간다. processing time 기준으로 윈도를 나누면 같은 기록도 얼마나 늦게 처리됐느냐에 따라 다른 구간에 들어갈 수 있다.

그러면 00초부터 10초 직전까지의 통계를 언제 내보낼까? Flink는 **watermark**로 event time이 어디까지 진행됐는지 나타낸다. 이 예제에서 각 입력이 주기적으로 내는 값은 그 입력에서 지금까지 본 가장 큰 이벤트 시각에서 2초와 1ms를 뺀 값이다. 예를 들어 14.000초를 봤다면 11.999초다. 그 뒤에 13.000초가 들어와도 최댓값은 그대로다. 두 채널에서 데이터를 받는 연산자는 일반적으로 양쪽 watermark의 최솟값을 쓴다. 한쪽만 앞서 갔을 때 느린 쪽 데이터까지 다 왔다고 판단하는 일을 피할 수 있다. [Flink 1.14의 watermark 문서](https://nightlies.apache.org/flink/flink-docs-release-1.14/docs/dev/datastream/event-time/generating_watermarks/) · [1.14.2의 계산 코드](https://github.com/apache/flink/blob/release-1.14.2/flink-core/src/main/java/org/apache/flink/api/common/eventtime/BoundedOutOfOrdernessWatermarks.java)

아래 시각은 모두 12:00:00을 기준으로 한 초다. 왼쪽은 처리 머신의 시각, 가운데 괄호는 레코드에 찍힌 시각이다. 해당 행의 레코드 처리 이후에 주기적 watermark 발행까지 관측한 것으로 놓았다. 유휴 표시는 주기 검사에서 발견되므로 마지막 수신 시각에 정확히 10초를 더한 순간으로 잡지 않았다.

| 처리 시각 | 관측한 일 | 연산자의 watermark |
| --- | --- | --- |
| 09초 | A(8.000), B(7.000) | 4.999초. A는 5.999초, B는 4.999초 |
| 15초 | A(14.000) | 4.999초. A는 11.999초 |
| 16초 | A(13.000) | 4.999초. A의 최댓값은 14.000초 |
| 20초 | B 유휴 판정 | 11.999초. 남은 A 기준으로 첫 집계 |
| 21초 | B 재개(8.500) | 11.999초. 늦은 기록을 반영해 다시 집계 |
| 22초 | B(14.000) | 11.999초. B가 최솟값 계산에 다시 참여 |
| 25초 | A(17.000), B(17.000) | 14.999초. 첫 윈도 상태 정리 |
| 26초 | B(9.000) | 14.999초. 첫 윈도에는 반영 불가 |
| 37초 | 두 채널 모두 유휴 | 이 예에서는 14.999초에 머무름 |

20초 행에서는 B가 유휴 상태가 되자 최솟값 계산에서 빠진다. 돌아온 B의 8.500초 기록 자체는 연산자에 도착한다. 다만 B의 watermark가 이미 내보낸 11.999초보다 뒤에 있어서 당장은 최솟값 계산에 끼지 못한다. 22초 행에서 B도 11.999초에 도달하면 다시 참여한다. 이미 내보낸 watermark는 거꾸로 가지 않는다.

모든 채널이 유휴가 되면 마지막으로 관측한 watermark 중 최댓값을 한 차례 내보낼 수 있다. 여기서는 두 값이 이미 14.999초여서 더 나아갈 곳이 없다. 20초 직전까지의 두 번째 윈도에는 데이터가 있어도, 벽시계가 37초를 지나간 사실만으로 그 윈도의 첫 결과가 나오지는 않는다. 입력이 재개돼 watermark를 밀어 올려야 한다. [Flink 1.14.2의 채널 watermark 병합 코드](https://github.com/apache/flink/blob/release-1.14.2/flink-streaming-java/src/main/java/org/apache/flink/streaming/runtime/watermarkstatus/StatusWatermarkValve.java)

## 첫 결과를 내는 때와 마지막으로 받는 때

첫 윈도는 `[0.000, 10.000)`이다. 10.000초에 찍힌 기록은 다음 윈도에 속한다. 이 윈도의 마지막 타임스탬프는 9.999초이고 기본 event-time 트리거는 watermark가 그 값에 닿거나 넘으면 발동한다. 표에서는 20초 행에서 그 조건을 처음 만족한다.

`allowed lateness` 5초는 첫 결과에 5초를 더 기다리라는 뜻이 아니다. 윈도 상태를 9.999 + 5.000 = 14.999초까지 유지한다. 그래서 21초에 들어온 8.500초 기록은 11.999초 watermark 뒤에 도착했어도 기존 윈도에 들어가 결과를 다시 낼 수 있다. 25초 행에서 watermark가 정리 시각에 닿은 뒤에는 26초에 들어온 9.000초 기록을 같은 윈도에 넣을 수 없다. 늦은 데이터를 별도 출력으로 받으려면 그 경로를 설정해야 한다. 집계 결과를 받는 쪽에서는 같은 윈도에 대한 두 번째 결과를 새로운 윈도의 값처럼 더하지 않도록 처리해야 한다. [Flink 1.14의 윈도와 allowed lateness 문서](https://nightlies.apache.org/flink/flink-docs-release-1.14/docs/dev/datastream/operators/windows/#allowed-lateness)

다음 글에서는 [자정이 지나 도착한 스탬프 인증을 어느 날에 넣을지](/posts/late-stamp-visits/) 다룬다. 집계가 어느 시각까지 진행됐는지 알면 운영 화면의 숫자를 설명할 수 있다. 손님이 혜택을 받을 수 있는지는 행사에서 어떤 증빙을 받아들이기로 했는지까지 봐야 한다.
