---
title: "쿼리를 보려고 켠 로거가 API를 느리게 만들 때: SQL 계측의 관찰자 효과와 ABBA 실험 설계"
description: "느린 API의 원인을 찾으려고 켠 상세 SQL 계측 자체가 병목이 되는 원인을 분석한다. ABBA 교차 측정으로 관찰자 효과를 분리하고, '0건'과 '미측정(null)'을 구분하며 정합성을 지키는 성능 실험 설계 원칙을 정리한다."
topic: "성능 측정 · 관측성"
date: 2026-12-19T18:50:00+09:00
category: "기술"
order: 1
---

배치성 API의 성능을 개선하면서 인덱스를 보완하고, 자잘한 삭제 쿼리를 묶고, 중복 조회를 줄였다. 단일 요청 응답 시간과 실행계획은 개선되었지만, 동시 부하를 걸면 p95 지연 시간이 여전히 1초를 넘겼고 DB 커넥션 풀 대기 시간도 크게 늘었다. 원인을 추적하려고 켜 둔 상세 SQL 계측기 자체가 부하를 만들고 있었다.

과거 NAVER에서 Pinpoint APM을 개발할 때도 에이전트가 대상 서비스의 병목이 되지 않도록 평상시 경로에서는 스택 트레이스 수집을 피하고, 문자열 조립을 미루며, 전역 락 경합이 생기지 않게 설계했다. 측정 도구의 비용이 커지면 관측 대상의 지연 특성이 바뀌는 관찰자 효과(Observer Effect)가 발생하기 때문이다. 서비스 성능 분석을 위해 ORM 로거에 상세 계측을 붙일 때도 같은 문제가 생긴다.

이 글은 상세 SQL 계측이 동시 부하에서 지연을 증폭시키는 원리, ABBA 교차 측정을 이용한 분리 검증, 정합성 검증 유지와 `0` 대 `null(미측정)` 구분 기준, 그리고 실험 결과의 해석 한계를 정리한다. 실제 운영 도메인이나 지표를 그대로 옮기지 않고, 가상의 주문 이력 일괄 아카이브 API와 합성 수치, 새로 작성한 Go 예제 코드로 상황을 재구성했다.

---

## 일반 ORM 로거와 상세 SQL 계측의 비용 차이

가상의 백오피스 API `POST /api/v1/orders/archive-batch`를 기준으로 살펴본다. 오래된 완료 주문 50건을 한 번에 정리하되, 실패 시 부분 진행 상태를 보존하기 위해 주문 단위로 트랜잭션을 연다. 주문 1건당 연관 이력 조회, 정산 상태 확인, 첨부 메타데이터 정리, 감사 로그 기록 등으로 약 28회의 SQL이 실행되므로, 요청 1건당 약 1,400회의 SQL 왕복이 발생한다.

운영 환경의 일반 ORM 로거는 주로 지연 평가(lazy evaluation) 방식을 쓴다. Go의 GORM 기반 로거를 예로 들면 다음과 같다.

```go
type ProductionDBLogger struct {
	slowThreshold time.Duration
}

func (l ProductionDBLogger) Trace(
	ctx context.Context,
	begin time.Time,
	fc func() (sql string, rowsAffected int64),
	err error,
) {
	elapsed := time.Since(begin)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		sqlText, rows := fc()
		logQueryError(ctx, callerSite(), sqlText, rows, elapsed, err)
		return
	}
	if elapsed <= l.slowThreshold {
		return
	}
	sqlText, rows := fc()
	logSlowQuery(ctx, callerSite(), sqlText, rows, elapsed)
}
```

오류가 없고 슬로우 쿼리 임계치(예: 200ms) 이하로 끝난 쿼리는 경과 시간만 계산하고 바로 반환한다. SQL 문자열을 포맷팅하는 `fc()`나 호출 스택을 읽는 `callerSite()`를 실행하지 않으므로 힙 할당과 락 경합이 거의 없다.

반면 쿼리 분석용 상세 SQL 계측기는 모든 쿼리에 대해 원문, 실행 시간, 호출 위치, `EXPLAIN` 재실행을 위한 바인딩 파라미터 스냅샷까지 즉시 평가해 기록한다.

```go
type DetailedSQLObserver struct {
	mu      sync.Mutex
	records map[string][]QueryRecord
}

func captureBindingsCallback(db *gorm.DB) {
	if _, ok := db.Statement.Context.Value(traceIDKey{}).(string); !ok {
		return
	}
	frozen := make([]any, len(db.Statement.Vars))
	for i, v := range db.Statement.Vars {
		val, _ := driver.DefaultParameterConverter.ConvertValue(v)
		if b, ok := val.([]byte); ok {
			val = slices.Clone(b)
		}
		frozen[i] = val
	}
	ctx := context.WithValue(db.Statement.Context, boundStmtKey{}, BoundStatement{
		SQL:  db.Statement.SQL.String(),
		Vars: frozen,
	})
	db.Statement.Context = ctx
}

func (o *DetailedSQLObserver) Trace(
	ctx context.Context,
	begin time.Time,
	fc func() (sql string, rowsAffected int64),
	err error,
) {
	traceID, ok := ctx.Value(traceIDKey{}).(string)
	if !ok {
		return
	}
	elapsedMS := float64(time.Since(begin).Microseconds()) / 1000
	sqlText, _ := fc()
	site := walkCallStack() // runtime.Callers + runtime.CallersFrames

	o.mu.Lock()
	o.records[traceID] = append(o.records[traceID], QueryRecord{
		SQL:       sqlText,
		CallSite:  site,
		ElapsedMS: elapsedMS,
		Err:       err,
	})
	o.mu.Unlock()
}
```

쿼리가 3~4개뿐인 일반 조회 API에서는 이 비용이 1ms 미만이라 잘 드러나지 않는다. 문제는 요청당 쿼리 수와 동시 요청 수가 곱해질 때 나타난다. 요청 1건이 1,400개의 SQL을 실행하고 초당 20건(20 RPS)의 부하가 들어오면 프로세스 내부에서는 초당 28,000회의 쿼리가 실행된다. 상세 계측이 켜져 있으면 초당 28,000번 바인딩 슬라이스를 복제하고, SQL 문자열을 포맷팅하며, `runtime.Callers`로 콜 스택 프레임을 순회한 뒤 프로세스 전역의 단일 `sync.Mutex`를 두고 여러 고루틴이 경합한다.

더 큰 문제는 이 작업이 트랜잭션 경계 안, 즉 DB 커넥션을 점유한 상태에서 실행된다는 점이다.

```text
[고루틴 1..N (트랜잭션 내 DB 커넥션 점유 중)]
        │
        ▼  쿼리 1회 종료마다 실행 (초당 ~28,000회)
  SQL 문자열 포맷팅 + 바인딩 복제 + runtime.Callers()
        │
        ▼  힙 할당 증가 → GC 빈도·스케줄러 경합 상승
  전역 sync.Mutex 획득 대기 (모든 요청 고루틴이 단일 락 경합)
        │
        ▼  트랜잭션 체류 시간 연장 → 커넥션 반환 지연
[DB 커넥션 풀 (크기 8) 대기열 급증]
        │
        ▼  비선형 지연 증폭
  단일 직렬 요청에서는 +16ms였던 차이가
  동시 20 RPS에서는 p95 수백 ms~1초 이상으로 확대
```

제한된 커넥션 풀 위에서 동시 트래픽이 겹치면 비선형 증폭(nonlinear amplification)이 일어난다. 직렬 요청에서는 커넥션 풀 경합이 없어 계측 비용이 15~20ms 수준에 그치지만, 동시 부하에서는 쿼리마다 붙는 지연과 락 대기가 커넥션 점유 시간을 늘리고, 늘어난 점유 시간이 대기열을 키우면서 p95 지연이 가파르게 올라간다.

이를 분리하려면 측정 모드를 둘로 나누어야 한다. 쿼리 구조와 실행계획을 분석할 때 쓰는 `detailed` 모드와, 운영과 동일한 일반 DB 로거로 순수 응답 지연을 재는 `normal` 모드다.

---

## ABBA 교차 측정으로 순서 편향 줄이기

계측기를 끄고 한 번만 다시 측정해 수치가 내려갔다고 결론 내리면 안 된다. 단일 `A → B`(상세 1회 후 일반 1회) 비교에서는 두 번째 실행이 빨라진 원인이 계측 해제인지 순서 효과(order effect)인지 구분할 수 없다.

첫 실행이 끝난 뒤에는 DB 공유 버퍼 풀과 OS 페이지 캐시가 이미 채워져 있거나 Go 런타임 힙이 확장되어 두 번째 실행이 유리해질 수 있다. 반대로 쓰기·삭제가 반복되는 워크로드에서는 죽은 튜플(dead tuple) 누적이나 인덱스 물리 배치 변화로 뒤쪽 실행이 불리해지기도 한다. 백그라운드 OS 작업이나 `autovacuum`이 특정 구간에만 겹칠 가능성도 있다.

따라서 동일한 빌드 바이너리, 스키마, 커넥션 풀 크기(8), 목표 도착률(20 RPS)을 고정하고 `상세 → 일반 → 일반 → 상세(ABBA)` 순서로 네 구간을 연속 실행한다.

```text
시간 흐름 ──────────────────────────────────────────────────────────▶

  [ 구간 1: 상세 A ]   [ 구간 2: 일반 A ]   [ 구간 3: 일반 B ]   [ 구간 4: 상세 B ]
   (워밍업 미완료,       (실제 로거,          (실제 로거,          (다시 상세 계측,
    초기 물리 상태)       비교 대상 1)         비교 대상 2)         후반부 물리 상태)

  ◀─── 단조 드리프트(캐시 워밍업 vs 테이블 팽창) 방향 확인 ───▶
```

`일반 A`와 `일반 B`가 단순 캐시 워밍업 덕분에 빨라진 것이라면 뒤이은 `상세 B`도 빨라져야 한다. 반대로 `일반` 구간에서 내려간 지연이 `상세 B`에서 다시 올라간다면 관측 모드 전환이 가역적인 지연 차이를 만든다는 근거가 된다. 동시에 `상세 A`와 `상세 B`의 차이를 통해 실험 도중 누적된 배경 드리프트 크기도 확인할 수 있다.

가상의 `POST /api/v1/orders/archive-batch` 시나리오(목표 SLA p95 < 800ms, 풀 크기 8, 동시 20 RPS, 각 구간 직렬 30건 + 혼합 동시 120건)에 합성 수치를 대입하면 다음과 같다.

| 측정 순서 | 관측 모드 | 직렬 p95 | 혼합(20 RPS) p95 | 요청당 SQL 수 | 혼합 구간 풀 대기 누적 |
| --- | --- | ---: | ---: | ---: | ---: |
| 상세 A | `detailed` | 112 ms | 1,380 ms | 1,402 | 48.2 s |
| 일반 A | `normal` | 96 ms | 540 ms | 미측정 (`null`) | 14.7 s |
| 일반 B | `normal` | 92 ms | 495 ms | 미측정 (`null`) | 13.9 s |
| 상세 B | `detailed` | 119 ms | 1,620 ms | 1,402 | 61.5 s |

이 결과에서 확인할 항목은 세 가지다.

1. **직렬과 동시 부하의 격차**: 직렬 p95는 `상세 A`(112ms)와 `일반 A`(96ms)의 차이가 16ms에 불과하다. 그러나 20 RPS 혼합 부하에서는 1,380ms 대 540ms로 격차가 커지고, 커넥션 풀 대기 누적 시간도 세 배 이상 차이 난다. 직렬 측정만으로 계측 오버헤드가 작다고 판단하면 안 된다.
2. **드리프트와 가역성 확인**: 같은 `detailed` 모드인데도 `상세 B`(1,620ms)가 `상세 A`(1,380ms)보다 240ms 느리다. 반복된 데이터 생성·정리 과정에서 DB 물리 상태나 배경 부하가 무거워졌음을 뜻한다. 그럼에도 `일반 A·B` 이후 `상세 B`에서 지연이 다시 크게 올랐으므로, `일반` 구간의 개선이 단순 워밍업 효과가 아님을 교차 확인할 수 있다.
3. **보수적 기준 채택**: `일반 A`(540ms)와 `일반 B`(495ms) 모두 800ms 기준을 통과했지만, 판정 근거로는 더 느린 540ms를 채택해야 한다. 최솟값을 고르면 실제 여유 폭을 과대평가하게 된다.

---

## 정합성 검증을 유지해야 하는 이유

`normal` 모드에서 끄는 대상은 상세 SQL 계측뿐이며, 정합성 검증은 유지해야 한다.

성능 테스트를 가볍게 만든다는 이유로 HTTP 응답 본문 파싱, 쓰기 후 DB 상태 검증, 보존 대상 데이터 확인, 테스트 데이터 복원 검증을 함께 생략하면 두 비교군이 동일한 작업을 정상 완료했는지 보장할 수 없다. HTTP 200을 반환했더라도 아카이브 대상 50건 중 일부가 누락되었거나 빈 본문이 내려온 응답은 빠른 처리가 아니라 오동작이다.

따라서 `normal` 모드에서도 HTTP 상태 코드, 응답 스키마와 의미 검증, 보존 행의 무결성, 감사 로그 건수, 실행 전후 테이블 행 수 복원 검증을 그대로 수행한다. 요약 판정 로직도 SQL 계측 여부와 무관하게 응답 오류가 하나라도 있으면 즉시 실패로 처리한다. 요청 지연 시간은 HTTP 요청의 시작과 끝에만 측정하고, 상태 검증과 데이터 정리는 측정 구간 밖에서 실행하면 지연 수치에 영향을 주지 않으면서 실험 신뢰도를 지킬 수 있다.

---

## 미수집 SQL을 0이 아니라 null로 남기기

`normal` 모드에서 수집하지 못한 SQL 횟수와 DB 실행 시간을 결과 파일에 어떻게 기록할지도 중요하다. Go는 구조체 필드를 채우지 않으면 영값(zero value)을 넣기 때문에, `Queries int`, `DBLatencyMS float64` 필드를 둔 채 계측을 건너뛰고 그대로 직렬화하면 다음과 같은 JSON이 남는다.

```json
{
  "case": "archive-batch-50",
  "latency_ms": 540.2,
  "status": 200,
  "queries": 0,
  "db_ms": 0
}
```

관측하지 않은 값(absence of observation)은 0건(observation of zero)과 다르다. 인메모리 캐시로 응답해 DB를 호출하지 않은 경우라면 `queries: 0`이 맞지만, 로거를 꺼서 세지 못한 API에 `queries: 0`이 기록되면 이후 분석가나 자동 회귀 검사 스크립트가 쿼리가 실행되지 않았다고 오독한다. SQL 상한을 검사하는 정책 평가기가 있다면 계측을 끄는 것만으로 검사를 통과하는 허점도 생긴다.

이를 막으려면 두 가지 장치가 필요하다.

1. **설정 단계의 Fail-Fast 검증**: `normal` 모드를 선택했는데 `EXPLAIN` 수집이나 트랜잭션 추적, 서버 대기 샘플링 같은 상세 진단 옵션이 함께 켜져 있으면, 옵션을 무시하지 말고 시작 단계에서 즉시 오류를 반환하고 종료해야 한다. 모호한 조합을 허용하면 일반 모드로 측정했다고 생각한 실행에 계측 콜백이 섞여 들어갈 수 있다.
2. **직렬화 계층의 명시적 `null` 구분**: `detailed` 모드에서 실제로 쿼리가 0회 실행된 경우에만 숫자 `0`을 기록하고, 계측이 꺼진 `normal` 모드에서는 `database_metrics_unavailable: true` 플래그와 함께 `queries: null`, `db_ms: null`을 출력한다.

```go
type ObservationMode string

const (
	ObserveDetailed ObservationMode = "detailed"
	ObserveNormal   ObservationMode = "normal"
)

type ProfileSettings struct {
	Mode              ObservationMode
	CaptureExplain    bool
	TraceTransactions bool
}

func (s ProfileSettings) Validate() error {
	switch s.Mode {
	case ObserveDetailed, ObserveNormal:
	default:
		return fmt.Errorf("unsupported observation mode: %q", s.Mode)
	}
	if s.Mode == ObserveNormal && (s.CaptureExplain || s.TraceTransactions) {
		return errors.New("normal mode cannot be combined with detailed DB diagnostics")
	}
	return nil
}

type RequestSample struct {
	Case                       string   `json:"case"`
	LatencyMS                  float64  `json:"latency_ms"`
	Status                     int      `json:"status"`
	Queries                    int      `json:"queries"`
	DBLatencyMS                float64  `json:"db_ms"`
	ResponseError              string   `json:"response_error,omitempty"`
	DatabaseMetricsUnavailable bool     `json:"database_metrics_unavailable,omitempty"`
}

func (s RequestSample) MarshalJSON() ([]byte, error) {
	type rawSample RequestSample
	if !s.DatabaseMetricsUnavailable {
		return json.Marshal(rawSample(s))
	}
	return json.Marshal(struct {
		rawSample
		Queries     *int     `json:"queries"`
		DBLatencyMS *float64 `json:"db_ms"`
	}{
		rawSample: rawSample(s),
		// 포인터 필드가 nil이므로 JSON에는 0이 아닌 null로 직렬화된다.
	})
}
```

결과 아티팩트를 검증하는 정책 평가기(policy evaluator)에도 같은 검증을 둔다. `mode == "normal"`인데 `queries`나 `db_ms`가 `null`이 아니거나, `database_metrics_unavailable`가 `true`가 아닌 샘플이 하나라도 있으면 평가를 실패시킨다.

```python
if observation_mode == "normal":
    assert not cohort.get("plans"), "normal mode must not attach SQL plans"
    for sample in cohort["samples"]:
        assert sample.get("database_metrics_unavailable") is True
        assert "queries" in sample and sample["queries"] is None
        assert "db_ms" in sample and sample["db_ms"] is None
```

역할을 이렇게 나누면 하나의 실행에서 SQL 분해와 순수 HTTP 지연을 동시에 얻으려 할 필요가 없다. 지연 판정은 `normal` 모드 아티팩트로 내리고, SQL 횟수와 실행계획 근거는 같은 빌드의 `detailed` 동반 실행(companion run) 결과로 나란히 보관한다.

---

## 실험 결과의 해석 범위와 한계

ABBA 교차 측정으로 관찰자 효과를 분리했더라도, 이 실험이 증명하는 범위와 통제하지 못한 변수는 구분해서 기록해야 한다.

앞선 합성 수치에서 `상세 A`(1,380ms)와 `일반 A`(540ms)의 차이는 840ms이지만, 이를 SQL 계측 함수 자체가 요청당 840ms의 CPU 시간을 썼다고 해석할 수는 없다. 상세 계측기는 HTTP 서버와 같은 프로세스 안에서 동작한다. 문자열 조립, 리플렉션 기반 바인딩 복제, 콜 스택 순회, 전역 뮤텍스 대기는 직접 CPU를 쓸 뿐 아니라 임시 객체 할당을 늘려 Go GC(Mark/Assist) 부담과 고루틴 스케줄러 경합을 키우고, 커넥션 풀 대기열을 연쇄적으로 길어지게 만든다. 따라서 관찰된 차이는 로거 함수 단독 비용이 아니라 동일 프로세스 내 상세 계측이 유발한 총체적 교란과 풀 경합 증폭의 합으로 봐야 한다.

또한 ABBA 설계가 순서 편향과 단조 드리프트를 줄여 주더라도 아래 변수는 완전히 통제할 수 없다.

- **Go GC 주기와 OS 스케줄링**: 짧은 부하 구간 안에서 GC 사이클이 개입하는 시점과 OS가 다른 백그라운드 프로세스에 CPU를 배분하는 비율은 구간마다 달라진다.
- **DB 캐시와 물리 상태**: 대량 쓰기·삭제와 정리를 반복하면 테이블 블록의 빈 공간, 인덱스 팽창, 공유 버퍼 적중률, PostgreSQL의 `autovacuum`이나 `autoanalyze` 실행 시점이 달라진다. 합성 표에서 `상세 A`(1,380ms)와 `상세 B`(1,620ms)가 다르게 나온 이유도 여기에 있다.
- **짧은 부하 구간의 한계**: 수 초 수준의 짧은 혼합 부하에서 `normal` 모드가 기준을 통과했다고 장시간 지속 부하에서도 안전하다고 보장할 수는 없다. 계측 오버헤드를 제거한 뒤 요청 도착 순서대로 지연 추이를 살펴보면 중앙값이 완만하게 상승하며 대기열이 쌓이는 경우가 있다. 실제로 짧은 구간을 통과한 API도 더 긴 유지 부하(sustained load)를 걸면 커넥션 풀 용량 부족이나 대량 적재 직후의 오래된 테이블 통계(`ANALYZE` 누락) 같은 구조적 병목이 드러나곤 한다.

---

## 정리

Pinpoint 같은 APM에서는 샘플링, 비동기 링 버퍼, 락 없는 스레드 로컬 수집, 슬로우·에러 경로 한정 수집으로 관측 비용을 통제한다. 서비스 API 성능 실험에서도 같은 원칙이 적용된다.

- 쿼리 수, 호출 위치, 실행계획을 분석할 때는 `detailed` 모드를 쓰고, 지연 예산 통과 여부를 판정할 때는 운영 로거와 같은 `normal` 모드로 측정한다.
- 두 모드를 비교할 때는 단일 전후 비교 대신 ABBA 교차 측정을 사용해 순서 효과와 드리프트를 확인하고, 보수적인 수치를 기준으로 삼는다.
- `normal` 모드에서도 응답·DB 정합성 검증은 그대로 유지하고, 측정하지 않은 SQL 수와 DB 시간은 `0`이 아니라 `null`과 미수집 플래그로 구분한다.
- 계측 오버헤드를 제거한 결과는 끝이 아니라 출발점이다. 동일 프로세스 교란과 미통제 변수를 감안해, 짧은 구간을 통과한 뒤에도 지속 부하에서 커넥션 풀과 실행계획 병목을 별도로 검증해야 한다.
