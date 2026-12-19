---
title: "OpenTelemetry가 수집하는 SQL 중 무엇을 버려야 할까?"
description: "주기적 백그라운드 쿼리가 독립된 Root Span으로 트레이스 저장소를 잠식할 때, 전체 샘플링 비율을 낮추는 대신 부모 없는 SQL 스팬만 선별적으로 드롭하는 커스텀 Sampler 설계와 그 한계를 정리한다."
topic: "OpenTelemetry · 관측성"
date: 2026-12-19T18:50:00+09:00
category: "기술"
order: 4
---

OpenTelemetry로 분산 트레이싱을 적용하면 HTTP 요청 아래에 SQL 스팬이 계층적으로 기록된다. 그러나 운영을 며칠 이어가면 트레이스 목록에 사용자 요청과 무관한 단독 SQL 트레이스가 대량으로 쌓이는 경우가 많다.

```text
gorm.Query   1.2ms   (root)
gorm.Row     0.8ms   (root)
gorm.Query   1.1ms   (root)
gorm.Query   0.9ms   (root)
GET /orders  42ms    (root)
  └─ gorm.Query  6.4ms
gorm.Query   1.0ms   (root)
```

원인은 주로 서버 기동 시 메타데이터 초기화 쿼리나, 수 초 간격으로 처리 대상을 확인하는 백그라운드 폴링 워커다. 사용자 요청에 속하지 않고 대부분 0건 조회로 끝나는 쿼리가 GORM OpenTelemetry 플러그인 같은 ORM 계측기를 거치면서 각각 독립된 루트 트레이스(Root Trace)로 생성된다.

이 글은 HTTP API와 백그라운드 폴링 워커가 함께 동작하는 가상의 Go 예약 서비스와 합성 샘플링 비율(기본 10%, 개발 환경 1%)을 기준으로, 독립 SQL 스팬을 선별 드롭하는 커스텀 `Sampler` 설계와 그 한계, 그리고 단위 테스트 검증 방법을 정리한다.

---

## 전체 샘플링 비율을 낮출 때의 문제

트레이스 수집량이 늘어날 때 개발 환경처럼 전체 저장량 자체를 줄여야 한다면 `TraceIDRatioBased(0.1)`을 `0.01`(1%)로 낮추는 방식이 유효하다. 하지만 백그라운드 SQL 잡음을 줄일 목적으로 프로덕션의 전체 샘플링 비율을 일괄 인하하면 원하는 효과가 나오지 않는다.

OpenTelemetry의 표준 샘플러 조합인 `ParentBased(TraceIDRatioBased(rate))`는 다음과 같이 동작한다.

- 부모가 없는 루트 스팬이 시작될 때만 `TraceIDRatioBased(rate)`로 샘플링 여부를 결정한다.
- 부모가 있는 하위 스팬은 별도로 결정하지 않고 부모의 샘플링 결과를 그대로 상속한다.

전체 `rate`를 10%에서 1%로 줄이면 5초마다 실행되는 백그라운드 폴링 SQL도 10분의 1로 줄지만, 장애 분석에 필요한 사용자 HTTP 요청과 그 하위 SQL 스팬도 동일하게 10분의 1로 줄어든다. 신호 대 잡음비(SNR)는 개선되지 않고 필요한 트레이스를 찾을 확률만 낮아진다.

과거 NAVER Pinpoint 같은 APM을 설계할 때도 핵심 질문은 샘플링 비율 이전에 무엇이 하나의 트레이스를 시작할 자격(Root Qualification)을 갖는가였다.

---

## 부모 스팬 유무에 따른 SQL 분류

서비스 내부에서 실행되는 SQL은 실행 맥락에 따라 세 경로로 구분할 수 있다.

```text
[경로 A] 무맥락 백그라운드 폴링 / 기동 시 초기화
  (부모 없음, context.Background())
  └── gorm.Query (Client)               ──▶ 독립 루트 스팬: 수집 가치 낮음 (Drop)

[경로 B] 사용자 HTTP API 요청
  GET /reservations/:id (Server, Root)  ──▶ ParentBased(Ratio) 결정
  └── gorm.Row (Client, Child)          ──▶ 부모 결정 그대로 따름 (보존)

[경로 C] 추적이 필요한 명시적 백그라운드 작업
  job.reconcile_payments (Internal, Root) ──▶ ParentBased(Ratio) 결정
  └── gorm.Update (Client, Child)         ──▶ 부모 결정 그대로 따름 (보존)
```

경로 A와 경로 B·C를 가르는 기준은 SQL 내용이 아니라 부모 스팬(Parent Span)의 유무다. HTTP 요청 중 실행되는 SQL은 `GET /reservations/:id` 서버 스팬의 하위로 기록된다. 결제 정산처럼 추적이 필요한 배치 작업이라면 루프 시작 시 `tracer.Start(ctx, "job.reconcile_payments")`로 명시적 작업 루트 스팬을 열고 그 `ctx`를 DB 호출에 전달하면 된다. 반면 부모 스팬 없이 `context.Background()`에서 곧바로 생성되는 `gorm.*` 클라이언트 스팬은 요청이나 명명된 작업 맥락이 없는 단독 파편이다.

---

## 커스텀 `Sampler`로 부모 없는 GORM 스팬 드롭하기

OpenTelemetry Go SDK의 `sdktrace.Sampler` 인터페이스를 감싸는 데코레이터로 이 경계를 구현할 수 있다.

```go
package observability

import (
	"strings"

	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// 기동 시 초기화나 주기적 폴링에서 발생하는 부모 없는 SQL 스팬은 드롭한다.
// API 요청이나 명시적 작업 스팬 아래의 SQL은 위임 샘플러(ParentBased)에 맡긴다.
type rootGORMFilter struct {
	delegate sdktrace.Sampler
}

func (s rootGORMFilter) ShouldSample(p sdktrace.SamplingParameters) sdktrace.SamplingResult {
	isClientSpan := p.Kind == trace.SpanKindClient
	isGORMSpan := strings.HasPrefix(p.Name, "gorm.")
	hasNoParent := !trace.SpanContextFromContext(p.ParentContext).IsValid()

	if isClientSpan && isGORMSpan && hasNoParent {
		return sdktrace.SamplingResult{Decision: sdktrace.Drop}
	}
	return s.delegate.ShouldSample(p)
}

func (s rootGORMFilter) Description() string {
	return "drop-root-gorm/" + s.delegate.Description()
}
```

`TracerProvider` 초기화 시 `ParentBased` 바깥에 이 필터를 감싼다.

```go
func newTraceSampler(samplingRate float64) sdktrace.Sampler {
	if samplingRate <= 0 {
		samplingRate = 1
	}
	base := sdktrace.ParentBased(sdktrace.TraceIDRatioBased(samplingRate))
	return rootGORMFilter{delegate: base}
}
```

스팬 이름 접두사(`gorm.`) 대신 OpenTelemetry 표준 속성인 `db.system`을 검사하면 더 범용적으로 보이지만, 실행 시점 문제가 있다. `ShouldSample`은 스팬 생성 직전(Start 시점)에 호출된다. 많은 ORM·DB 계측 플러그인은 스팬을 먼저 생성한 뒤 쿼리 콜백에서 `span.SetAttributes(semconv.DBSystem...)`로 DB 속성을 추가하므로, `ShouldSample` 호출 시점의 `p.Attributes`에는 `db.system`이 아직 없을 수 있다. 반면 스팬 종류(`SpanKindClient`), 스팬 이름(`gorm.Query`, `gorm.Row` 등), 부모 컨텍스트(`p.ParentContext`)는 시작 시점에 이미 확정되어 있다.

이 필터의 동작은 다음과 같다.

1. 부모 없는 GORM 클라이언트 스팬은 샘플링 비율이 100%(`1.0`)여도 즉시 `Drop`된다.
2. HTTP 요청(`SpanKindServer`)이나 명시적 작업 스팬 하위의 GORM 스팬은 `hasNoParent`가 거짓이므로 필터를 통과하며, 부모가 샘플링되면 함께 기록된다.
3. gRPC나 외부 HTTP 호출 같은 다른 루트 스팬의 샘플링 규칙은 변경하지 않는다.

---

## 커스텀 필터의 세 가지 한계

이 필터는 구현이 단순하지만 세 가지 명확한 트레이드오프가 있다.

### 1. `context.Context` 전파 누락 버그 은폐
실제 사용자 HTTP 요청을 처리하는 코드에서 실수로 `db.WithContext(ctx)` 대신 `db.WithContext(context.Background())`를 호출하거나, 요청 컨텍스트를 넘기지 않은 고루틴에서 DB를 조회하는 경우를 가정하자. `rootGORMFilter`는 이를 정상적인 5초 폴링 워커와 구분할 수 없으므로 사용자 요청 경로의 쿼리를 경고 없이 드롭한다. 필터가 없을 때는 트레이스 목록에 뜬 고아 SQL을 보고 컨텍스트 전파 누락을 우연히 발견할 수 있었지만, 필터를 적용하면 이 신호도 함께 사라진다.

### 2. Head-based Sampling에 따른 에러·슬로우 쿼리 누락
`ShouldSample`은 쿼리 실행 직전에 결정을 내리는 Head-based Sampling이다. 부모 스팬이 없는 백그라운드 폴링 쿼리에서 DB 데드락이나 5초짜리 슬로우 쿼리가 발생해도 시작 시점에 이미 `Drop`되었으므로 트레이스에 남지 않는다.

이를 보완하려면 관측 수단의 역할을 분리해야 한다.

- **추적이 필요한 백그라운드 작업**: 작업 단위의 명시적 루트 스팬을 열어 `ctx`를 전달해 하위 SQL과 에러가 트레이스에 기록되게 한다.
- **DB 전반의 상태 감시**: 커넥션 풀 고갈, 쿼리 지연 분포, 에러율은 트레이스가 아니라 메트릭과 구조화 로그로 감시한다. 트레이스는 요청 맥락을 따라 병목을 분석하는 도구이지 모든 쿼리를 빠짐없이 집계하는 수단이 아니다.
- **에러 트레이스 사후 보존**: 실행 결과에 따라 트레이스를 남기려면 SDK가 아니라 OpenTelemetry Collector 단계의 Tail-based Sampling을 사용해야 한다. 단, 모든 스팬을 Collector까지 전송해 메모리에 버퍼링하는 인프라 비용이 추가된다.

### 3. 플러그인 스팬 명명 규칙에 대한 결합
`strings.HasPrefix(p.Name, "gorm.")` 조건은 GORM OpenTelemetry 플러그인이 스팬 이름을 `gorm.Query`, `gorm.Row`, `gorm.Create` 형태로 생성한다는 전제에 의존한다. 플러그인 업그레이드로 스팬 이름이 OpenTelemetry DB Semantic Conventions(예: `SELECT reservations`) 형태로 바뀌거나, 일부 코드가 GORM 없이 `database/sql`을 직접 계측하면 필터가 의도대로 동작하지 않는다.

---

## `InMemoryExporter` 기반 단위 테스트로 정책 검증하기

샘플링 정책 오류는 컴파일 에러나 런타임 장애를 일으키지 않으므로, 장애 분석 시점에 뒤늦게 SQL 스팬 누락을 발견하기 쉽다. 플러그인 스팬 이름 변경에 따른 회귀까지 함께 막으려면 실제 ORM 플러그인과 `tracetest.NewInMemoryExporter()`, 인메모리 SQLite를 연결해 단위 테스트로 고정해야 한다.

```go
func TestBackgroundSQLDropsWhileRequestSQLAndErrorExport(t *testing.T) {
	exporter := tracetest.NewInMemoryExporter()
	provider := newTracerProvider(resource.Empty(), exporter, 1.0)
	prev := otel.GetTracerProvider()
	otel.SetTracerProvider(provider)
	defer otel.SetTracerProvider(prev)
	defer func() { _ = provider.Shutdown(context.Background()) }()

	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Use(otelgorm.NewPlugin(otelgorm.WithoutMetrics())); err != nil {
		t.Fatal(err)
	}

	// 1) 부모 스팬 없는 백그라운드 SQL -> Exporter에 아무것도 남지 않아야 한다.
	var v int
	if err := db.WithContext(context.Background()).Raw("SELECT 1").Scan(&v).Error; err != nil {
		t.Fatal(err)
	}
	if err := provider.ForceFlush(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := len(exporter.GetSpans()); got != 0 {
		t.Fatalf("부모 없는 SQL이 %d개 스팬을 내보냈다 (기대값: 0)", got)
	}

	// 2) HTTP 서버 스팬 아래의 SQL + 에러 상태 -> 요청과 SQL 2개 모두 보존되어야 한다.
	ctx, parent := provider.Tracer("test").Start(
		context.Background(),
		"GET /reservations",
		oteltrace.WithSpanKind(oteltrace.SpanKindServer),
	)
	if err := db.WithContext(ctx).Raw("SELECT 1").Scan(&v).Error; err != nil {
		t.Fatal(err)
	}
	parent.SetStatus(codes.Error, "downstream failure")
	parent.End()

	if err := provider.ForceFlush(context.Background()); err != nil {
		t.Fatal(err)
	}
	spans := exporter.GetSpans()
	if len(spans) != 2 {
		t.Fatalf("요청 트레이스가 %d개 스팬을 내보냈다 (기대값: 2)", len(spans))
	}

	var linkedSQL, preservedError bool
	for _, span := range spans {
		if span.Name == "gorm.Row" {
			linkedSQL = span.Parent.SpanID() == parent.SpanContext().SpanID() &&
				span.SpanContext.TraceID() == parent.SpanContext().TraceID()
		}
		if span.Name == "GET /reservations" {
			preservedError = span.Status.Code == codes.Error
		}
	}
	if !linkedSQL || !preservedError {
		t.Fatalf("SQL 부모 연결=%v, 요청 에러 상태=%v", linkedSQL, preservedError)
	}
}
```

이 테스트는 두 가지를 동시에 검증한다. 첫째, 현재 GORM 플러그인 버전이 실제로 `gorm.Row` 스팬을 생성하고 `rootGORMFilter`가 이를 정상적으로 드롭하는지 확인한다. 플러그인 업그레이드로 스팬 이름이 바뀌면 테스트가 즉시 실패한다. 둘째, 부모 스팬이 있는 경로에서는 하위 SQL의 `Parent.SpanID()`, `TraceID()`, 그리고 부모의 `codes.Error` 상태가 Exporter까지 그대로 전달됨을 보장한다. 여기에 `TraceID` 경계값과 샘플링/미샘플링 부모 컨텍스트 조합 테스트를 추가하면 `ParentBased` 위임 계약 회귀도 함께 방지할 수 있다.

---

## 정리

백그라운드 폴링 SQL이 트레이스 저장소를 채울 때는 전체 샘플링 비율을 낮추기 전에 루트 스팬 자격을 먼저 정리해야 한다.

- `ParentBased(TraceIDRatioBased(rate))` 바깥에 커스텀 `Sampler`를 두어 부모 없는 `gorm.*` 클라이언트 스팬만 드롭하면 사용자 요청과 명시적 작업의 SQL 스팬은 그대로 보존된다.
- `ShouldSample` 호출 시점에는 `db.system` 속성이 아직 채워지지 않았을 수 있으므로 스팬 종류, 스팬 이름, 부모 컨텍스트를 기준으로 판별한다.
- 이 방식은 컨텍스트 전파 누락 은폐, Head-based Sampling에 따른 백그라운드 에러 누락, 플러그인 스팬 이름 결합이라는 한계가 있으므로 명시적 작업 루트 스팬, 메트릭·로그 감시, `InMemoryExporter` 기반 단위 테스트를 함께 두어야 한다.
