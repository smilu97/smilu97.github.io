---
title: "쿼리를 보려고 켠 로거가 API를 느리게 만들 때: SQL 계측의 관찰자 효과와 ABBA 실험 설계"
description: "느린 API의 원인을 찾으려 상세 SQL 계측을 켰다가, 오히려 계측 자체가 병목이 된 경험을 풀어낸다. ABBA 교차 측정으로 관찰자 효과를 분리하고, '0건'과 '미측정(null)'을 구분하며 정합성을 지키는 성능 실험 설계 원칙을 정리한다."
topic: "성능 측정 · 관측성"
date: 2026-12-19T18:50:00+09:00
category: "기술"
order: 1
---

어느 날 성능 테스트 결과표를 들여다보다가 묘한 기시감에 멈춰 섰다.

며칠째 매달리던 배치성 API가 있었다. 인덱스를 보완하고, 자잘한 삭제 쿼리를 묶고, 중복 조회도 덜어냈다. 단일 요청 응답 시간은 꽤 얌전해졌고, 실행계획에서도 눈에 띄는 전체 테이블 스캔은 대부분 사라졌다. 그런데 동시 부하만 걸면 p95 지연 시간이 여전히 1초를 훌쩍 넘겼다. 커넥션 풀 대기 시간은 눈덩이처럼 불어나고 있었다.

이상했다. 쿼리 하나하나의 실행 시간은 짧은데, 왜 전체 응답 시간은 좀처럼 내려오지 않을까. 답을 찾으려고 나는 원래 켜 두었던 상세 SQL 계측 출력을 더 꼼꼼히 뒤적였다. 요청마다 어떤 SQL이 몇 번 날아가는지, 바인딩된 파라미터는 무엇인지, 어느 소스 파일 몇 번째 줄에서 호출했는지까지 낱낱이 찍어 주는 측정기였다.

그러다 문득 시선이 애플리케이션 코드가 아니라 **측정기 코드**로 향했다.

잠깐, 우리가 지금 보고 있는 지연은 API의 속도일까, 아니면 API를 들여다보는 현미경의 무게일까.

과거 NAVER에서 Pinpoint 같은 APM(Application Performance Management)을 개발할 때, 팀 안에서 귀에 못이 박히도록 되뇌던 원칙이 하나 있었다. **"관측 에이전트는 자신이 감시하는 서비스의 병목이 되어서는 안 된다."** 바이트코드를 조작해 메서드 전후에 훅을 심을 때도, 예외가 아닌 평상시 경로에서는 스택 트레이스를 함부로 뜨지 않았고, 문자열 조립을 최대한 미뤘으며, 모든 스레드가 하나의 락을 두고 다투지 않도록 구조를 짰다. 측정 도구가 무거워지면 관측 대상의 상태 자체가 바뀌어 버리는 **관찰자 효과(Observer Effect)**를 경계했기 때문이다.

재미있는 건, APM을 만들던 개발자도 서비스 백엔드 쪽 의자로 자리를 옮겨 앉으면 똑같은 함정에 기가 막히게 잘 빠진다는 사실이다. "성능 분석할 때만 잠깐 쓰는 프로파일러니까"라는 안일한 마음으로 ORM 로거에 몇 줄을 덧붙이는 순간, 그 측정기는 어느새 서비스가 감당해야 할 또 하나의 부하가 되어 있다.

이 글에서는 그 깨달음에서 출발해, SQL 계측이 만들어 내는 관찰자 효과를 어떻게 의심하고 검증했는지, 그리고 결과를 속이지 않는 비교 실험을 어떻게 설계했는지 이야기하려 한다. 실제 서비스의 도메인이나 운영 지표를 그대로 옮기는 대신, **가상의 주문 이력 일괄 아카이브 API와 합성 수치, 새로 작성한 Go 예제 코드**로 상황을 재구성했다. 구체적인 숫자는 예시이지만, 그 안에 담긴 실험 설계의 판단과 함정은 실제 현장에서 마주한 고민 그대로다.

---

## 평범한 로거와 친절한 계측기 사이의 간극

가상의 시나리오를 하나 떠올려 보자. 오래된 완료 주문을 한 번에 50건씩 정리하는 백오피스 API `POST /api/v1/orders/archive-batch`가 있다. 각 주문은 실패 시 부분 진행 상태를 보존해야 해서 주문 단위로 트랜잭션을 연다. 주문 1건을 아카이브하는 동안 연관 이력 조회, 정산 상태 확인, 첨부 메타데이터 정리, 감사 로그 기록 등을 거치며 대략 28회의 SQL이 실행된다. 요청 하나에 약 1,400회의 SQL 왕복이 일어나는 셈이다.

운영 서버에 붙어 있는 평범한 ORM 로거는 의외로 무심하다. Go의 GORM 기반 로거를 예로 들면, 대개 이런 모양을 띤다.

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

핵심은 **지연 평가(lazy evaluation)**다. 쿼리가 오류 없이 끝나고 슬로우 쿼리 임계치(예: 200ms)보다 빠르게 통과하면, `Trace` 메서드는 시간 차이만 계산하고 곧장 반환한다. SQL 문자열을 포맷팅하는 `fc()`도 부르지 않고, 호출 스택을 훑는 `callerSite()`도 실행하지 않는다. 힙 할당도, 락 경합도 거의 없다.

반면 원인을 정밀하게 추적하려고 만든 상세 SQL 계측기는 훨씬 부지런하고 친절하다. 요청별로 모든 쿼리의 원문과 실행 시간, 호출 위치, 심지어 나중에 `EXPLAIN`을 재실행할 수 있도록 바인딩 파라미터 스냅샷까지 모아 둔다.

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

얼핏 보면 "Go에서 저 정도 작업이 얼마나 걸리겠어?" 싶을 수 있다. 실제로 쿼리 3~4개만 날리는 일반 조회 API에서는 이 차이가 소수점 아래 밀리초 수준에 묻혀 티가 거의 나지 않는다.

문제는 **곱셈과 동시성**이 만날 때 터진다.

요청 하나가 1,400개의 SQL을 실행하고, 이 API에 초당 20건(20 RPS)의 부하가 들어온다고 가정해 보자. 애플리케이션 프로세스 안에서는 매초 **28,000번**의 쿼리가 실행된다. 상세 계측기가 켜져 있으면 초당 28,000번씩 바인딩 슬라이스를 복제하고, SQL 문자열을 포맷팅하고, `runtime.Callers`로 콜 스택 프레임을 풀어헤친 뒤, **프로세스 전역의 단일 `sync.Mutex`**를 차지하기 위해 수십 개의 고루틴이 줄을 선다.

더 고약한 지점은 그다음에 온다. 이 작업이 트랜잭션 경계 안쪽, 즉 **DB 커넥션을 점유한 채** 일어난다는 사실이다.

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
  동시 20 RPS에서는 p95 수백 ms~1초 이상으로 팽창
```

APM을 개발할 때 늘 경계하던 **비선형 증폭(nonlinear amplification)**의 교과서 같은 장면이다. 직렬로 한 건씩 쏠 때는 커넥션 풀 경합이 없으니 계측 비용이 기껏해야 15~20ms 덧붙는 정도로 보인다. 하지만 제한된 커넥션 풀 위에 동시 트래픽이 얹히는 순간, 각 쿼리에 붙은 마이크로초 단위의 지체와 락 대기가 커넥션 점유 시간을 늘리고, 늘어난 점유 시간은 대기열을 키우며, 대기열은 다시 p95 꼬리 지연을 가파르게 밀어 올린다.

의심이 여기까지 닿았을 때, 나는 비로소 측정 모드를 둘로 갈라야겠다고 마음먹었다. 평소처럼 쿼리 구조와 실행계획을 해부할 때 쓰는 **`detailed` 모드**와, 애플리케이션의 실제 운영 DB 로거를 그대로 둔 채 순수 응답 지연을 확인하는 **`normal` 모드**다.

---

## 한 번 끄고 비교하면 안 되는 이유: ABBA 교차 설계

의심이 확신으로 바뀌는 순간, 개발자에게 가장 위험한 유혹이 찾아온다. 계측기를 끄고 테스트를 딱 한 번 돌려 본 뒤, 숫자가 절반으로 떨어지면 "아, 로거 때문이었네!" 하고 서둘러 결론을 내리고 싶어지는 것이다.

하지만 단일 A → B 비교(상세 측정 1회 후 일반 측정 1회)는 성능 실험에서 가장 흔히 속아 넘어가는 구조다. 두 번째 실행이 빨라졌을 때, 그 이유가 정말 계측기를 꺼서인지 아니면 **순서 효과(order effect)** 때문인지 가려낼 방법이 없기 때문이다.

첫 번째 실행 직후에는 데이터베이스의 공유 버퍼 풀과 OS 페이지 캐시가 이미 따뜻해져 있을 수 있다. Go 런타임의 힙 영역이 한 차례 확장된 뒤라 두 번째 실행에서는 초기 메모리 할당 비용이 덜 들 수도 있다. 반대로 쓰기·삭제가 반복되는 워크로드에서는 시간이 지날수록 테이블의 죽은 튜플(dead tuple)이 쌓이거나 인덱스 물리 배치가 흩어지면서 뒤쪽 실행이 오히려 불리해지기도 한다. 배경에서 돌던 OS 작업이나 오토배큠(autovacuum)이 어느 한쪽 구간에만 겹칠 가능성도 늘 열려 있다.

그래서 나는 동일한 빌드 바이너리, 동일한 스키마와 커넥션 풀 크기(8), 동일한 목표 도착률(20 RPS)을 고정한 상태에서 **상세 → 일반 → 일반 → 상세(ABBA)** 순서로 네 구간을 연달아 대조하는 실험을 택했다.

```text
시간 흐름 ──────────────────────────────────────────────────────────▶

  [ 구간 1: 상세 A ]   [ 구간 2: 일반 A ]   [ 구간 3: 일반 B ]   [ 구간 4: 상세 B ]
   (워밍업 미완료,       (실제 로거,          (실제 로거,          (다시 상세 계측,
    초기 물리 상태)       비교 대상 1)         비교 대상 2)         후반부 물리 상태)

  ◀─── 단조 드리프트(캐시 워밍업 vs 테이블 팽창) 방향 확인 ───▶
```

ABBA 대칭 구조의 미덕은 명쾌하다. 만약 `일반 A`와 `일반 B`가 단순히 캐시 워밍업 덕분에 빨라진 것이라면, 그 뒤에 이어지는 `상세 B` 역시 빨라져야 한다. 반대로 `일반` 구간에서 뚝 떨어졌던 지연 시간이 `상세 B`를 켜자마자 다시 치솟는다면, 최소한 관측 모드의 전환이 가역적인 지연 차이를 만들어 내고 있다는 강한 신호를 얻는다. 동시에 `상세 A`와 `상세 B` 사이의 차이는 실험이 진행되는 동안 쌓인 배경 드리프트(물리적 상태 변화나 캐시·GC 변동)의 크기를 눈으로 가늠하게 해 준다.

앞서 설정한 가상의 `POST /api/v1/orders/archive-batch` 시나리오(목표 SLA p95 < 800ms, 풀 크기 8, 동시 20 RPS, 각 구간 직렬 30건 + 혼합 동시 120건)에 합성 수치를 대입해 보면 이런 그림이 펼쳐진다.

| 측정 순서 | 관측 모드 | 직렬 p95 | 혼합(20 RPS) p95 | 요청당 SQL 수 | 혼합 구간 풀 대기 누적 |
| --- | --- | ---: | ---: | ---: | ---: |
| 상세 A | `detailed` | 112 ms | 1,380 ms | 1,402 | 48.2 s |
| 일반 A | `normal` | 96 ms | 540 ms | 미측정 (`null`) | 14.7 s |
| 일반 B | `normal` | 92 ms | 495 ms | 미측정 (`null`) | 13.9 s |
| 상세 B | `detailed` | 119 ms | 1,620 ms | 1,402 | 61.5 s |

이 표를 볼 때 놓치지 말아야 할 대목이 세 가지 있다.

첫째, **직렬과 동시 부하의 격차**다. 직렬 p95만 보면 `상세 A(112ms)`와 `일반 A(96ms)`의 차이는 16ms에 불과하다. 하지만 20 RPS 혼합 부하로 옮겨 가면 `1,380ms` 대 `540ms`로 간극이 수백 밀리초 이상 벌어지고, 커넥션 풀 대기 누적 시간도 세 배 이상 뛴다. 직렬 벤치마크만 보고 "계측 오버헤드는 미미하다"고 단정하면 안 되는 이유다.

둘째, **`상세 A(1,380ms)`와 `상세 B(1,620ms)`의 차이**다. 같은 상세 모드인데도 마지막 구간이 240ms 더 느려졌다. 반복되는 데이터 생성·정리 과정에서 DB의 물리 상태나 백그라운드 부하가 조금씩 무거워졌다는 뜻이다. 만약 `상세 A → 일반 A`만 찍고 끝냈다면, 우리는 뒤쪽 드리프트의 존재조차 모른 채 숫자를 읽었을 것이다. 반대로 `상세 B`가 다시 크게 튀어 올랐기 때문에, `일반 A·B`의 개선이 단순 워밍업 효과가 아님도 교차 확인된다.

셋째, **보수적 기준 선택**이다. `일반 A(540ms)`와 `일반 B(495ms)`가 모두 800ms 기준을 통과했을 때, 현행 근거로 채택해야 할 숫자는 더 예쁜 495ms가 아니라 **더 느린 540ms**다. 성능 측정에서 낙관적인 최솟값을 고르기 시작하면 리포트는 곧 자기기만이 된다.

---

## 정합성을 내려놓는 순간, 그 벤치마크는 거짓말을 한다

측정 모드를 분리하면서 가장 먼저 세운 규칙이 하나 있다. **`normal` 모드에서 꺼야 하는 것은 '상세 SQL 계측'뿐이지, '정합성 검증'이 아니다.**

성능 테스트를 가볍게 만들겠다고 HTTP 응답 본문 파싱을 빼거나, 쓰기 작업 뒤의 DB 상태 검증·보존 데이터 확인·테스트 데이터 정리 검증을 함께 꺼 버리는 경우를 종종 본다. 당장은 하네스가 깔끔해 보이지만, 그 순간부터 실험은 가장 중요한 전제를 잃는다. **"두 비교군이 정말 똑같은 일을 올바르게 끝마쳤는가?"**

응답 코드는 200인데 정작 아카이브 대상 50건 중 일부가 누락되었거나, 직렬화 오류가 난 빈 본문을 돌려보내며 50ms 만에 끝난 요청은 '빠른 API'가 아니다. 그냥 '빠르게 망가진 API'다.

그래서 `normal` 모드에서도 요청이 끝난 뒤의 HTTP 상태 코드 확인, 응답 스키마·의미 검증, 보존되어야 할 다른 행의 무결성 확인, 감사 로그 건수, 그리고 실행 전후의 테이블 행 수 복원 검증은 한 줄도 빼지 않고 그대로 유지해야 한다. 요약 판정 로직 역시 SQL 계측 가능 여부와 무관하게 응답 오류가 하나라도 있으면 즉시 실패 처리해야 한다. 성능 측정 시간은 요청의 시작과 끝에만 재고, 상태 검증과 정리는 측정 창 바깥의 별도 단계에서 수행하면 지연 수치에 영향을 주지 않으면서도 실험의 신뢰도를 지킬 수 있다.

---

## '0건'과 '미측정'을 섞으면 지표가 썩는다

정합성만큼이나 집요하게 챙겨야 했던 또 하나의 설계 디테일이 있다. 바로 **`normal` 모드에서 수집하지 못한 SQL 횟수와 DB 시간을 어떻게 표현할 것인가**였다.

Go 언어는 구조체 필드를 채우지 않으면 영값(zero value)을 부여한다. `Queries int`, `DBLatencyMS float64` 같은 필드를 가진 샘플 구조체에서 SQL 계측기를 건너뛴 채 그대로 JSON으로 직렬화하면 어떤 일이 벌어질까. 결과 파일에는 태연하게 이런 문자열이 찍힌다.

```json
{
  "case": "archive-batch-50",
  "latency_ms": 540.2,
  "status": 200,
  "queries": 0,
  "db_ms": 0
}
```

이 JSON은 명백한 거짓말이다. **관측하지 않은 것(absence of observation)은 0건(observation of zero)이 아니다.**

실제로 인메모리 캐시에서 응답을 내려주어 DB를 한 번도 치지 않은 API라면 `queries: 0`이 정당한 사실이다. 하지만 로거를 꺼 두어서 세지 못한 배치 API에 `queries: 0`이 기록되는 순간, 몇 주 뒤 이 아티팩트를 열어 본 동료나 자동화된 회귀 검사 스크립트는 "이 API는 쿼리를 0번 날린다"고 오독한다. 심지어 SQL 상한선을 검사하는 정책 평가기가 있다면, 계측기를 끈 것만으로 SQL 효율성 검사를 공짜로 통과해 버리는 우스운 구멍이 뚫린다.

이 혼동을 원천 차단하려면 두 가지 장치가 함께 맞물려야 한다.

첫째, **설정 단계의 Fail-Fast 검증**이다. `normal` 모드를 선택해 놓고 동시에 `EXPLAIN` 수집이나 트랜잭션 추적, 서버 대기 샘플링 같은 상세 진단 옵션을 함께 켠 경우에는 조용히 무시하거나 몰래 계측기를 켜지 말고, 시작 단계에서 즉시 오류를 내고 종료해야 한다. 모호한 조합이 통과되는 순간 "나는 일반 모드로 잰 줄 알았는데 알고 보니 콜백이 붙어 있었다"는 사고가 난다.

둘째, **직렬화 계층에서의 명시적 `null` 구분**이다. 상세 모드에서 실제로 0개의 쿼리가 실행되었을 때는 숫자 `0`을 유지하되, 관측기가 꺼진 경우에는 `database_metrics_unavailable: true` 플래그와 함께 `queries: null`, `db_ms: null`을 명시적으로 내보낸다.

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

여기에 결과 아티팩트를 검증하는 정책 평가기(policy evaluator) 쪽에도 한 겹 더 안전장치를 둔다. `mode == "normal"`인 아티팩트인데 `queries`가 `null`이 아니라 숫자 `0`으로 들어 있거나, 반대로 `database_metrics_unavailable`가 `true`가 아닌 샘플이 하나라도 섞여 있으면 평가 자체를 실패시킨다.

```python
if observation_mode == "normal":
    assert not cohort.get("plans"), "normal mode must not attach SQL plans"
    for sample in cohort["samples"]:
        assert sample.get("database_metrics_unavailable") is True
        assert "queries" in sample and sample["queries"] is None
        assert "db_ms" in sample and sample["db_ms"] is None
```

이렇게 역할을 분리하고 나면 실험의 구도도 한결 또렷해진다. 하나의 실행에서 "정확한 SQL 분해·실행계획"과 "운영에 가까운 순수 HTTP 지연"이라는 두 마리 토끼를 동시에 잡으려 욕심부리지 않는다. **지연 판정은 `normal` 모드의 아티팩트로 내리고, SQL 횟수와 실행계획의 증거는 같은 빌드의 `detailed` 동반 실행(companion run)으로 나란히 보존한다.**

---

## 관찰자 효과를 걷어낸 뒤에 솔직히 인정해야 할 것들

ABBA 교차 측정까지 마치고 나면 기분이 꽤 후련해진다. 표에 적힌 숫자들도 깔끔하고, 가설도 설득력 있게 맞아떨어진다. 하지만 좋은 엔지니어링 기록은 여기서 한 걸음 더 물러서서 **"이 실험이 증명한 것"**과 **"여전히 증명하지 못한 것"**을 가르는 데서 완성된다.

앞선 합성 사례에서 `상세 A(1,380ms)`와 `일반 A(540ms)`의 차이는 840ms였다. 그렇다고 "우리 SQL 계측기가 요청당 840ms를 잡아먹었다"고 말할 수 있을까. **아니다.**

먼저, 상세 계측기가 HTTP 서버와 **같은 프로세스 안**에서 실행된다는 점을 기억해야 한다. SQL 문자열 조립, 리플렉션 기반 바인딩 복제, 콜 스택 워킹, 전역 뮤텍스 대기는 그 자체의 CPU 시간만 쓰는 것이 아니다. 수많은 임시 객체를 쏟아내며 Go 가비지 컬렉터(GC)의 Mark/Assist 부담을 키우고, 고루틴 스케줄러를 바쁘게 만들며, 앞서 살펴본 것처럼 커넥션 풀의 대기열을 연쇄적으로 길어지게 만든다. 따라서 관찰된 지연 차이는 '로거 함수 단독의 순수 비용'이 아니라, **동일 프로세스 내 상세 계측이 유발한 총체적 교란과 풀 경합 증폭의 합**으로 해석하는 편이 정직하다.

둘째, ABBA가 순서 편향과 단조 드리프트를 크게 줄여 주는 것은 맞지만, **세상의 모든 변수를 얼려 놓지는 못한다.**

- **Go GC 주기와 OS 스케줄링**: 짧은 부하 구간 안에서 GC 사이클이 하필 어느 타이밍에 끼어드느냐, OS가 다른 백그라운드 프로세스에 CPU 슬라이스를 얼마나 내주느냐는 완전히 통제할 수 없다.
- **데이터베이스 캐시와 물리 상태**: 대량 쓰기·삭제 후 정리를 반복하는 환경에서는 테이블 블록의 빈 공간, 인덱스 팽창, 공유 버퍼 적중률, 그리고 PostgreSQL의 `autovacuum`이나 `autoanalyze`가 깨어나는 시점이 구간마다 미묘하게 달라진다. 실제로 합성 표에서도 `상세 A(1,380ms)`와 `상세 B(1,620ms)`가 같지 않았던 이유가 바로 여기에 있다.
- **짧은 도착 구간의 착시**: 수 초 남짓한 짧은 혼합 부하에서 `normal` 모드가 기준을 통과했다고 해서, 그 API가 장시간 지속 부하에서도 안전하다고 보장되지는 않는다. 관측 안개를 걷어내고 나서 요청 도착 순서대로 지연 추이를 다시 쪼개 보면, 중앙값이 서서히 우상향하며 대기열이 쌓이고 있는 경우가 적지 않다. 실제로 짧은 구간을 통과한 뒤 더 긴 유지 부하(sustained load)로 시험했을 때, 커넥션 풀 용량 부족이나 대량 적재 직후의 낡은 테이블 통계(`ANALYZE` 누락) 같은 **진짜 구조적 병목**이 뒤늦게 민낯을 드러내는 일은 흔하다.

관찰자 효과를 제거한다는 것은 API를 빠르게 만드는 마법이 아니다. **뿌옇게 김이 서린 안경을 닦아 내는 일**에 가깝다. 안경을 닦고 나면, 그제야 계측기의 그림자 뒤에 숨어 있던 진짜 병목들—여전히 너무 많은 SQL 왕복, 빡빡한 커넥션 풀, 통계가 어긋난 실행계획—이 또렷하게 보이기 시작한다.

---

## APM을 만들던 손과 서비스를 고치던 손이 만나는 자리

돌아보면 Pinpoint APM을 개발하던 시절의 고민과, 지금 백엔드 API의 p95를 깎으며 마주한 고민은 결국 하나의 질문으로 모인다.

**"보이지 않으면 고칠 수 없지만, 너무 가까이서 들여다보면 보고 싶은 대상이 변해 버린다. 그 사이에서 우리는 어떤 해상도를 선택할 것인가?"**

APM에서는 이 딜레마를 샘플링 비율, 비동기 링 버퍼, 락 없는 스레드 로컬 수집, 그리고 슬로우·에러 경로에만 상세 정보를 수집하는 조건부 계측으로 풀어낸다. 서비스 성능 실험의 세계에서도 원리는 다르지 않다.

평소 진단할 때는 과감히 무거운 현미경(`detailed`)을 들이대어 쿼리 수와 호출 위치, 실행계획을 낱낱이 파헤치면 된다. 하지만 "이 API가 실제로 지연 예산을 지키는가"를 판정할 때는 현미경을 치우고 운영과 닮은 가벼운 렌즈(`normal`)로 갈아 끼워야 한다. 둘을 비교할 때는 순서 편향에 속지 않도록 ABBA처럼 대칭적으로 교차 검증하고, 빠르다는 착각에 취하지 않도록 정합성 검증은 끝까지 놓지 않으며, 재지 않은 값은 절대로 `0`이 아니라 `미측정(null)`으로 남겨 두어야 한다.

측정 도구를 의심할 줄 아는 태도, 그리고 측정 결과가 말해 주지 않는 한계까지 정직하게 적어 두는 습관. 어쩌면 성능 최적화의 절반은 코드를 고치는 일이고, 나머지 절반은 **내가 들고 있는 자가 휘어 있지 않은지 먼저 확인하는 일**인지도 모르겠다.
