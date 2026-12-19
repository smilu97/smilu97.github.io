---
title: "OpenTelemetry가 수집하는 SQL 중 무엇을 버려야 할까?"
description: "주기적 백그라운드 쿼리가 독립된 Root Span으로 트레이스 저장소를 잠식할 때, 전체 샘플링 비율을 낮추는 대신 부모 없는 SQL 스팬만 선별적으로 드롭하는 커스텀 Sampler 설계와 그 맹점을 다룬다."
topic: "OpenTelemetry · 관측성"
date: 2026-12-19T18:50:00+09:00
category: "기술"
order: 4
---

예전에 NAVER Pinpoint 같은 APM(Application Performance Monitoring) 시스템을 개발하던 시절부터, 분산 트레이싱을 다루는 엔지니어들이 가장 자주 빠지는 함정이 하나 있었다. 계측(instrumentation)을 처음 붙이고 나면 대시보드에 스팬이 쏟아지는 모습이 꽤 뿌듯하다. HTTP 요청 아래로 SQL 쿼리가 가지런히 매달리고, 각 구간이 몇 밀리초 걸렸는지 한눈에 들어온다.

그런데 며칠만 지나 트레이스 목록을 다시 열어 보면 기묘한 풍경이 펼쳐진다. 정작 보고 싶은 사용자 요청 트레이스 사이로, 아무 부모도 없이 덩그러니 떠 있는 단독 SQL 트레이스들이 화면을 가득 메우고 있다.

```text
gorm.Query   1.2ms   (root)
gorm.Row     0.8ms   (root)
gorm.Query   1.1ms   (root)
gorm.Query   0.9ms   (root)
GET /orders  42ms    (root)
  └─ gorm.Query  6.4ms
gorm.Query   1.0ms   (root)
```

어디서 온 쿼리들일까. 추적해 보면 범인은 대개 비슷하다. 서버가 기동할 때 메타데이터를 읽는 초기화 쿼리, 몇 초마다 깨어나 처리할 예약이나 만료된 티켓이 있는지 DB를 슬쩍 찔러보는 백그라운드 폴링 워커들이다. 사용자 요청의 일부도 아니고, 대부분 "처리할 행 0건"으로 끝나는 일상적인 심장박동 같은 쿼리들이 Go의 ORM 트레이싱 플러그인(GORM OpenTelemetry 플러그인 등)을 만나 각각 독립된 **루트 트레이스(Root Trace)**로 승격되어 버린 것이다.

이 글은 HTTP API와 백그라운드 폴링 워커가 함께 도는 가상의 Go 예약 서비스와 합성 샘플링 비율(예: 기본 10%, 개발 환경 1%)을 바탕으로, 이런 독립 SQL 트레이스를 어떻게 다루고 어디서 경계를 그어야 하는지 정리한 기록이다.

---

## 샘플링 비율을 낮추면 잡음과 단서가 같이 사라진다

트레이스 수집량이 불어나고 목록이 지저분해지면, 가장 먼저 손이 가는 레버는 샘플링 비율이다. `TraceIDRatioBased(0.1)`로 10%를 수집하던 설정을 `0.01`(1%)로 확 깎아 내리는 식이다. 물론 개발 환경처럼 절대적인 수집량 자체를 눌러야 할 때는 전체 비율을 낮추는 조정이 유효하다.

하지만 "백그라운드 SQL 잡음을 줄이려고" 프로덕션의 전체 샘플링 비율을 일괄적으로 낮추면, 의도와 전혀 다른 일이 벌어진다.

OpenTelemetry에서 표준처럼 쓰는 샘플러 조합은 `ParentBased(TraceIDRatioBased(rate))`다. 이 조합은 단순하고 합리적인 규칙을 따른다.

- 부모가 없는 **루트 스팬**이 시작될 때만 `TraceIDRatioBased(rate)`로 주사위를 굴린다.
- 부모가 있는 **하위 스팬**은 새로 주사위를 굴리지 않고, 부모가 내린 결정을 그대로 상속한다.

문제는 전체 `rate`를 낮출 때 이 주사위가 **잡음과 단서를 가리지 않는다**는 점이다. 비율을 10%에서 1%로 줄이면, 5초마다 돌아가는 백그라운드 폴링 SQL도 10분의 1로 줄어들지만, 정작 장애가 났을 때 원인을 추적해야 할 **사용자 HTTP 요청과 그 아래 매달린 SQL 스팬들도 똑같이 10분의 1로 증발한다.** 신호 대 잡음비(SNR)는 전혀 나아지지 않은 채, 정작 필요할 때 트레이스를 찾을 확률만 떨어지는 셈이다.

APM을 만들던 입장에서 돌아보면, 이건 "몇 퍼센트를 뽑을까(Sampling Rate)"의 문제가 아니다. 그보다 앞선 단계의 질문, 즉 **"무엇이 하나의 트레이스를 시작할 자격(Root Qualification)을 갖는가"**에 대한 문제다.

---

## 트레이스의 입구가 될 자격

서비스 안에서 실행되는 SQL을 가만히 분류해 보면 크게 세 갈래로 나뉜다.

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

경로 A와 경로 B·C의 결정적인 차이는 SQL 문장 자체가 아니라 **맥락(Parent Span)의 유무**다.

HTTP 요청 처리 도중에 나가는 SQL은 `GET /reservations/:id`라는 서버 스팬 아래에 매달려 있다. 결제 정산처럼 정말로 추적이 중요한 배치 작업이라면, 작업 루프가 시작될 때 개발자가 명시적으로 `tracer.Start(ctx, "job.reconcile_payments")`처럼 작업 루트 스팬을 열어 주고 그 `ctx`를 DB 호출에 넘겨 주면 된다. 그러면 그 아래에서 실행되는 모든 SQL은 자연스럽게 부모의 결정을 물려받는다.

반면 아무런 부모 스팬 없이 `context.Background()`에서 곧장 튀어나오는 `gorm.*` 클라이언트 스팬은 요청의 이야기도, 명명된 작업의 이야기도 들려주지 못한다. 트레이스 관점에서는 맥락이 잘린 파편에 가깝다.

---

## 20줄짜리 커스텀 `Sampler`로 선 긋기

OpenTelemetry Go SDK의 `sdktrace.Sampler` 인터페이스는 의외로 작고 깔끔하다. 기존 `ParentBased` 샘플러를 그대로 감싸는 데코레이터(decorator) 하나를 얹으면, 우리가 원하는 경계선을 불과 20줄 남짓한 코드로 표현할 수 있다.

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

그리고 TracerProvider를 초기화할 때 이 필터를 `ParentBased` 바깥에 한 겹 씌워 준다.

```go
func newTraceSampler(samplingRate float64) sdktrace.Sampler {
	if samplingRate <= 0 {
		samplingRate = 1
	}
	base := sdktrace.ParentBased(sdktrace.TraceIDRatioBased(samplingRate))
	return rootGORMFilter{delegate: base}
}
```

여기서 한 가지 궁금증이 들 수 있다. *"스팬 이름 문자열(`gorm.`) 대신, OpenTelemetry 표준 속성인 `db.system`을 검사하면 더 범용적이지 않을까?"*

좋은 질문이고, 실제로 OpenTelemetry의 동작 시점을 모르면 흔히 밟는 함정이기도 하다. `ShouldSample`은 **스팬이 막 생성되는 순간(Start 시점)**에 호출된다. 많은 ORM·DB 트레이싱 플러그인은 스팬을 먼저 생성한 뒤, 쿼리 콜백이 진행되면서 `span.SetAttributes(semconv.DBSystem...)`로 DB 속성을 덧붙인다. 즉 `ShouldSample`이 실행되는 시점의 `p.Attributes`에는 아직 `db.system`이 들어 있지 않을 수 있다. 반면 스팬 종류(`SpanKindClient`), 스팬 이름(`gorm.Query`, `gorm.Row` 등), 그리고 부모 컨텍스트(`p.ParentContext`)는 스팬이 시작될 때 이미 확정되어 있다.

이 작은 필터가 만들어 내는 효과는 명확하다.

1. 부모 없는 GORM 클라이언트 스팬은 샘플링 비율이 100%(`1.0`)로 설정된 환경에서조차 즉시 `Drop`된다.
2. HTTP 요청(`SpanKindServer`)이나 명시적 작업 스팬 아래의 GORM 스팬은 `hasNoParent`가 거짓이므로 필터를 통과하고, 부모가 샘플링되었다면 예외 없이 함께 기록된다.
3. HTTP 요청 외에 gRPC나 외부 HTTP 호출 같은 다른 루트 스팬의 샘플링 계약은 한 글자도 건드리지 않는다.

---

## 이 필터가 조용히 삼켜버리는 것들

코드는 20줄로 깔끔하게 끝났지만, 엔지니어링에서 진짜 중요한 대목은 늘 "이 깔끔함이 무엇을 희생하고 있는가"를 직시하는 순간부터 시작된다. 이 설계에는 반드시 알고 넘어가야 할 세 가지 솔직한 한계가 있다.

### 1. `context.Context` 전파 누락 버그가 침묵 속에 묻힌다
가장 아픈 트레이드오프다. 누군가 실제 사용자 HTTP 요청을 처리하는 서비스 코드 어딘가에서 실수로 `db.WithContext(ctx)` 대신 `db.WithContext(context.Background())`를 적었다고 가정해 보자. 혹은 요청 컨텍스트를 넘기지 않고 고루틴을 하나 띄워 DB 조회를 실행했다.

`rootGORMFilter`의 눈에는 그 쿼리 역시 "부모 없는 `gorm.*` 클라이언트 스팬"으로 보인다. 필터는 그것이 무해한 5초 폴링 워커인지, 개발자가 컨텍스트 전파를 빠뜨린 사용자 요청 쿼리인지 구분할 방법이 없다. 결과적으로 **실제 API 경로에서 실행된 중요한 쿼리가 아무런 경고 없이 트레이스에서 사라진다.**

필터가 없던 시절에는 트레이스 화면에 둥둥 떠 있는 고아 SQL을 보며 "어, 이 쿼리 왜 요청에 안 묶이고 따로 떨어졌지?" 하고 컨텍스트 누락을 우연히 발견할 기회라도 있었다. 이 필터를 켜는 순간, 그 우연한 경보기까지 같이 끄는 셈이 된다.

### 2. Head-based Sampling이라 에러·슬로우 쿼리도 같이 버려진다
`ShouldSample`은 쿼리가 DB로 출발하기 직전에 결정을 내리는 **Head-based Sampling**이다. 만약 부모 스팬을 열어 두지 않은 백그라운드 폴링 쿼리에서 DB 데드락이 나거나 5초짜리 슬로우 쿼리가 터졌더라도, 시작 시점에 이미 `Drop` 판정을 받았기 때문에 트레이스에는 흔적도 남지 않는다.

이 문제를 피하려면 역할 분담이 분명해야 한다.

- **추적할 가치가 있는 백그라운드 작업**은 반드시 작업 단위의 명시적 루트 스팬을 열어 `ctx`를 내려보낸다. 그래야 그 아래 SQL과 에러가 트레이스로 남는다.
- **DB 전반의 건강 상태**(커넥션 풀 고갈, 쿼리 지연 분포, 에러율)는 트레이스에 의존하지 않고 **메트릭과 구조화 로그**로 별도의 감시망을 깔아 둔다. Pinpoint 시절부터 늘 되뇌던 원칙이지만, 트레이스는 "맥락을 따라가며 병목을 해부하는 현미경"이지 모든 쿼리를 빠짐없이 세는 계량기가 아니다.
- 에러가 발생한 트레이스만 사후에 골라 남기고 싶다면, SDK가 아니라 OpenTelemetry Collector 단계의 **Tail-based Sampling**을 도입해야 한다. 물론 모든 스팬을 Collector까지 일단 보내고 메모리에 버퍼링해야 하는 인프라 비용과 맞바꾸는 선택이다.

### 3. 플러그인 명명 규칙에 대한 결합도
`strings.HasPrefix(p.Name, "gorm.")` 조건은 현재 사용 중인 GORM OpenTelemetry 플러그인이 스팬 이름을 `gorm.Query`, `gorm.Row`, `gorm.Create` 같은 형태로 짓는다는 사실에 기대고 있다. 만약 향후 플러그인 메이저 업그레이드로 스팬 이름이 OpenTelemetry DB Semantic Conventions(예: `SELECT reservations`) 형태로 바뀌거나, 코드베이스 일부가 GORM을 거치지 않고 `database/sql`을 직접 계측하기 시작하면 이 필터는 조용히 빗나가기 시작한다.

---

## 운영 대시보드 대신 단위 테스트에서 스팬을 세어보기

샘플링 정책이 은근히 무서운 이유는, 잘못 짜도 컴파일 에러도 안 나고 애플리케이션도 멀쩡히 돌아가기 때문이다. 운영에 배포하고 한참 뒤 장애가 났을 때 트레이스 화면을 열어 보고서야 "아, SQL이 하나도 안 찍히고 있었네" 하고 깨닫기 쉽다. 앞서 짚은 플러그인 이름 변경 같은 회귀도 마찬가지다.

그래서 샘플링 필터는 설정 파일 한 줄로 넘기지 않고, 실제 ORM 플러그인부터 Exporter까지 한 줄로 엮은 단위 테스트로 묶어 두는 편이 안전하다. OpenTelemetry Go SDK의 `tracetest.NewInMemoryExporter()`와 인메모리 SQLite만 있으면 외부 수집기 없이도 실제 전송 직전의 스팬을 그대로 검사할 수 있다.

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

이 테스트 하나가 두 가지를 동시에 지켜 준다. 첫째, 지금 쓰고 있는 GORM 플러그인 버전이 실제로 `gorm.Row` 같은 스팬을 만들고 `rootGORMFilter`가 그것을 의도대로 걸러내는지 확인한다. 만약 플러그인 업그레이드 후 스팬 이름이 바뀌면 이 테스트가 곧장 빨간불을 켜 줄 것이다. 둘째, 부모 스팬이 있는 경로에서는 하위 SQL의 `Parent.SpanID()`와 `TraceID()`, 그리고 부모의 `codes.Error` 상태가 온전히 Exporter까지 도달함을 보증한다. 여기에 더해 `TraceID` 경계값과 샘플링된/미샘플링된 부모 컨텍스트를 조합한 단위 테스트까지 곁들이면 `ParentBased` 위임 계약이 깨질 여지도 함께 닫을 수 있다.

---

관측 가능성(Observability)을 오래 다루다 보면 결국 하나의 문장으로 수렴하게 된다. 좋은 관측 파이프라인은 "세상의 모든 스팬을 다 모으는 시스템"이 아니다. **무엇을 포기해도 장애를 읽을 수 있는지 스스로 설명할 수 있고, 그 기준을 코드와 테스트로 고정해 둔 시스템**이다. 부모 없는 SQL을 조용히 내려놓기로 했다면, 그 대가로 컨텍스트 전파 규율과 메트릭 안전망을 함께 쥐고 가는 것—그 균형 위에 올려 둘 때 비로소 트레이스 화면이 다시 읽을 만한 이야기가 된다.
