---
title: "DB에는 저장됐는데 왜 화면에는 이전 값이 보일까?"
description: "Go 컨텍스트 취소 전파와 조회-수정 경합이 만들어내는 캐시 불일치의 원인을 짚고, 삭제 대신 세대(버전) 키로 전환해 경합을 차단한 설계와 테스트 전략을 정리한다."
topic: "Go · 캐시 동시성"
date: 2026-12-19T18:50:00+09:00
category: "기술"
order: 2
---

매장 정보를 수정해 DB에 정상 저장했고 수정 로직 끝에 캐시 무효화 호출도 들어 있는데, 화면에는 여전히 이전 값이 노출되는 경우가 있다. 로컬 단일 요청에서는 재현되지 않지만, 동시 트래픽이 몰리거나 클라이언트 연결이 중간에 끊기는 시점에 DB와 캐시가 어긋나고 TTL이 끝날 때까지 구버전이 유지된다.

이 문제는 무효화 호출 누락이 아니라 두 가지 동시성 경계에서 발생한다. 하나는 DB 커밋 직후 요청 컨텍스트가 취소되면서 캐시 무효화가 실행되지 않는 문제이고, 다른 하나는 `DEL` 기반 무효화가 이미 진행 중이던(in-flight) 조회 요청의 지연 쓰기를 막지 못하는 조회-수정 경합이다.

이 글은 매장 상세 정보(이름, 주소, 카테고리, 진행 중인 혜택)를 다국어로 제공하는 가상의 Go API 서비스를 기준으로 두 원인과 해결 방법, 결정적 재현 테스트, 설계상의 한계를 정리한다. 본문에 등장하는 서비스 구조, 코드, 실행 타임라인은 실제 백엔드 캐시 문제를 설명하기 위해 재구성한 가상 사례다.

---

## DB 커밋 직후 요청 컨텍스트가 취소되는 문제

Go HTTP 서버에서는 보통 핸들러의 `r.Context()`를 서비스, DAO, 캐시 계층까지 그대로 전달한다. 클라이언트가 연결을 끊으면 불필요한 DB 쿼리도 함께 중단되므로 일반적인 읽기나 커밋 이전 단계에서는 유용하다.

문제는 DB 커밋 직후 실행되는 캐시 무효화 단계에서 생긴다. 운영자가 매장 정보를 수정해 서버가 DB 트랜잭션 `UPDATE`와 커밋을 마쳤지만, 응답 반환 직전에 브라우저 종료, 모바일 네트워크 단절, 프록시 타임아웃 등이 발생하면 Go HTTP 서버가 요청 컨텍스트를 취소한다. 이어서 실행되는 `InvalidatePlaceDetail(ctx, placeID)`에 취소된 `ctx`를 그대로 넘기면 Redis 클라이언트는 요청을 전송하기도 전에 `context.Canceled`를 반환하고 종료한다.

```text
[클라이언트] --수정 요청--> [API 서버] --UPDATE & COMMIT--> [DB: 새 값 반영 완료]
      X (연결 종료 / 타임아웃)
                             ctx 취소됨!
                             |--Invalidate(ctx)--> [Redis]  X 실행 전에 즉시 취소
```

DB 트랜잭션은 이미 커밋되어 되돌릴 수 없고, 클라이언트도 연결이 끊어져 에러 응답을 받을 수 없다. 결국 DB에는 새 값이 남고 캐시에는 이전 값이 그대로 유지된다.

이를 막으려면 커밋 전후로 컨텍스트 수명을 분리해야 한다. DB 커밋 이전에는 요청 컨텍스트 취소를 따라 트랜잭션을 롤백해도 정합성이 깨지지 않는다. 반면 커밋을 통과한 뒤의 캐시 무효화나 연관 인덱스 갱신은 이미 확정된 상태 변경을 마무리하는 작업이므로 클라이언트 취소에 연동되면 안 된다.

Go 1.21에 추가된 `context.WithoutCancel`을 사용하면 이 경계를 명확히 분리할 수 있다.

```go
const invalidationTimeout = 2 * time.Second

func (r *PlaceDetailRepository) pushInvalidation(
	ctx context.Context,
	placeID string,
) error {
	// 요청의 trace ID나 로깅 값은 유지하되, 클라이언트 취소 전파만 끊어낸다.
	// 대신 무제한 대기를 막기 위해 짧은 독립 타임아웃을 건다.
	bounded, cancel := context.WithTimeout(
		context.WithoutCancel(ctx),
		invalidationTimeout,
	)
	defer cancel()

	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		if err := r.versions.BumpPlace(bounded, placeID); err == nil {
			return nil
		} else {
			lastErr = err
		}
	}

	// 개별 키 갱신이 실패해 전역 무효화로 폴백할 때도
	// 이미 타임아웃이 소진된 bounded 컨텍스트를 재사용하지 않는다.
	fallbackCtx, fallbackCancel := context.WithTimeout(
		context.WithoutCancel(ctx),
		invalidationTimeout,
	)
	defer fallbackCancel()

	return r.versions.BumpGlobal(fallbackCtx)
}
```

구현 시 주의할 점은 두 가지다.

1. **취소 분리와 독립 타임아웃**: `context.Background()` 대신 `context.WithoutCancel(ctx)`를 쓰면 trace ID나 로깅 값은 유지하면서 취소 신호와 데드라인만 분리할 수 있다. 취소가 끊어지는 만큼 무제한 대기를 막기 위해 짧은 독립 타임아웃(`invalidationTimeout`)을 반드시 걸어야 한다.
2. **폴백 경로의 컨텍스트 재사용 금지**: 첫 시도가 타임아웃으로 실패해 전역 무효화 폴백으로 넘어갈 때 이미 기한이 지난 `bounded` 컨텍스트를 재사용하면 폴백도 `context.DeadlineExceeded`로 즉시 실패한다. 폴백 호출에는 새 타임아웃 컨텍스트를 생성해야 한다.

이 경계 조건은 테스트로 직접 검증해야 한다. ORM의 커밋 직후 훅(예: GORM의 `After("gorm:commit_or_rollback_transaction")` 콜백)에서 요청 컨텍스트의 `cancel()`을 호출하면 커밋 직후 취소 상황을 정확히 재현할 수 있다. 이때도 캐시 버전이 정상 증가하고 다음 조회가 DB의 새 값을 반환하는지 자동화 테스트로 고정해 둔다.

---

## `DEL` 기반 무효화와 조회-수정 경합

컨텍스트 취소 전파를 차단해도 DB 갱신 후 캐시 키를 `DEL`로 지우는 방식에는 구조적 경합이 남는다. 가상의 매장 `place-1`의 이름이 `"옛날 카페"`에서 `"새 카페"`로 변경되는 시점을 순서대로 보면 다음과 같다.

```text
[조회 요청 A]                 [수정 요청 B]                 [캐시]            [DB]
     |                             |                           |               |
     |-- GET place-1 (미스) ---------------------------------->|               |
     |-- SELECT place-1 ------------------------------------------------------>|
     |<-- "옛날 카페" 반환 (직렬화·GC 등으로 잠시 지연) -----------------------|
     |                             |                           |               |
     |                             |-- UPDATE name="새 카페" & COMMIT -------->|
     |                             |-- DEL place-1 ----------->| (키 비워짐)   |
     |                             |   (수정 완료 응답)        |               |
     |                                                         |               |
     |   (뒤늦게 깨어난 조회 요청 A가 손에 든 구버전을 기록)   |               |
     |-- SET place-1 = "옛날 카페" (TTL 5분) ----------------->|               |
     |                                                         |               |
     |                 [이후 5분 동안 모든 조회가 "옛날 카페" 반환]            |
```

수정 요청 B는 DB 커밋과 캐시 삭제를 정상 수행했고, 조회 요청 A도 자신이 DB를 읽은 시점의 값을 캐시에 기록했을 뿐이다. 그러나 두 요청이 동일한 캐시 키 공간에서 역순으로 교차하면서 구버전이 캐시에 다시 적재된다.

`DEL`은 호출 시점에 캐시에 들어 있는 값만 지우며, 이미 DB를 떠나 애플리케이션 메모리에서 처리 중인 조회 결과를 막지 못한다. 프로세스 내 인메모리 캐시(L1)와 분산 Redis(L2)를 함께 두거나 캐시 적재를 비동기 고루틴으로 처리하는 구조에서는 이 경합 구간이 더 넓어진다.

---

## 삭제 대신 세대(버전) 키로 전환하기

이 경합을 구조적으로 막으려면 기존 캐시 키를 삭제하는 대신, 세대(버전) 번호를 캐시 키의 일부로 포함해 조회 시점과 수정 이후의 키 공간을 분리해야 한다.

매장 상세 조회 캐시 키에 두 층위의 버전을 둔다.

- **전역 버전(`gv`)**: 영향 범위를 특정 매장으로 좁히기 어려운 변경(여러 매장에 걸친 공통 정책 변경, 혜택의 대상 매장 이전 등)이 발생했을 때 증가시키는 버전이다.
- **개별 매장 버전(`sv`)**: 특정 매장의 이름·혜택·카테고리 등이 수정되었을 때 해당 매장만 증가시키는 버전이다.

프로세스 내부 인메모리 캐시(L1)를 함께 사용한다면 분산 버전 외에 로컬 세대(`lg`, `ls`)까지 붙여 키를 구성한다.

```text
분산 캐시 키:  place-detail:ko:place-1:v1:gv1:sv2
로컬 캐시 키:  place-detail:ko:place-1:v1:gv1:sv2:lg1:ls2
```

같은 조회 A와 수정 B의 경합을 세대 키 구조에서 다시 추적하면 다음과 같다.

1. 조회 A가 시작 시 버전 저장소에서 `(gv=1, sv=1)`을 읽는다. A의 캐시 키는 `...:gv1:sv1`로 고정된다.
2. A가 DB에서 `"옛날 카페"`를 읽고 지연되는 동안, 수정 B가 DB에 `"새 카페"`를 커밋하고 `place-1`의 버전을 `sv=2`로 증가시킨다(`INCR`).
3. 새로운 조회 C는 `(gv=1, sv=2)`를 읽는다. `...:gv1:sv2`는 비어 있으므로 DB에서 `"새 카페"`를 조회해 `...:gv1:sv2`에 저장한다.
4. 이후 조회 A가 `"옛날 카페"`를 캐시에 기록하더라도 대상 키는 `...:gv1:sv1`이다.

```text
[조회 A (sv=1)]   [수정 B]           [조회 C (sv=2)]    [버전 저장소]      [캐시 공간]
       |              |                     |                 |                 |
       |-- 버전 조회 ---------------------------------------->| gv=1, sv=1      |
       |  (DB에서 "옛날 카페" 읽고 지연)    |                 |                 |
       |              |-- INCR sv(place-1) ------------------>| sv=2            |
       |              |                     |-- 버전 조회 --->| gv=1, sv=2      |
       |              |                     |-- SET ...:gv1:sv2 = "새 카페" --->|
       |-- SET ...:gv1:sv1 = "옛날 카페" (고립된 구세대 슬롯) ----------------->|
       |                                                                        |
       |               [이후 모든 요청은 sv=2만 보므로 오염되지 않음]           |
```

지연된 구버전 쓰기는 구세대 슬롯에 격리되므로 최신 세대를 덮어쓰지 못한다. 읽기와 쓰기를 분산 락으로 직렬화할 필요가 없고, `ko`/`en` 같은 다국어 키나 옵션별 파생 키를 일일이 찾아 삭제할 필요도 없다. `place-1`의 `sv`만 올리면 해당 매장에 속한 모든 파생 캐시가 한 번에 논리적으로 무효화되며, 다른 매장(`place-2`)의 캐시는 그대로 유지된다.

Redis 기반 버전 저장소 구현 예시는 다음과 같다.

```go
type PlaceVersionStore interface {
	Versions(ctx context.Context, placeID string) (global int64, place int64, err error)
	BumpPlace(ctx context.Context, placeID string) error
	BumpGlobal(ctx context.Context) error
}

// Redis Cluster 환경에서 MGET 한 번(1 RTT)으로 두 버전을 함께 읽기 위해
// 같은 해시 태그({place-detail})를 공유하도록 키 네임스페이스를 맞춘다.
func globalVersionKey() string {
	return "ver:{place-detail}:global"
}

func placeVersionKey(placeID string) string {
	return "ver:{place-detail}:place:" + placeID
}

func (s *RedisPlaceVersionStore) Versions(
	ctx context.Context,
	placeID string,
) (int64, int64, error) {
	res, err := s.redis.MGet(ctx, []string{
		globalVersionKey(),
		placeVersionKey(placeID),
	})
	if err != nil {
		return 0, 0, err
	}

	globalVer := parseOrDefault(res[0], 1)
	if res[1].IsNil() {
		// 존재하지 않거나 한 번도 수정되지 않은 매장을 조회할 때
		// 읽기 경로에서 버전 키를 새로 만들지 않는다.
		// 무작위 ID 스캔 공격으로 키 공간이 무한정 불어나는 것을 막기 위함이다.
		return globalVer, 0, nil
	}
	placeVer, err := parseInt64(res[1].Value())
	if err != nil {
		return 0, 0, err
	}
	return globalVer, placeVer, nil
}
```

읽기 경로에서 없는 버전 키를 `SETNX`로 초기화하면 안 된다. 공개 API에 존재하지 않는 임의의 `placeID`가 대량 유입될 경우 읽기 요청만으로 Redis와 로컬 맵에 빈 버전 키가 무한히 쌓이기 때문이다. 읽기 경로에서는 키가 없을 때 `0`으로 해석하고 쓰기를 수행하지 않으며, 실제 수정 시점에 `INCR`로 `0`을 `1`로 올리면 충분하다.

---

## 채널을 이용한 결정적 경합 재현 테스트

경합 버그 수정은 테스트에서 해당 실행 순서를 결정적으로 재현해 검증해야 한다. `time.Sleep(50 * time.Millisecond)` 같은 대기 시간에 의존하면 CI 환경 부하에 따라 성공 여부가 흔들린다.

Go에서는 `started`, `release` 채널 두 개로 경합 시퀀스를 고정할 수 있다.

```go
func TestInFlightReadCannotOverwriteAfterInvalidation(t *testing.T) {
	repo := newTestPlaceRepository(t)

	started := make(chan struct{})
	release := make(chan struct{})
	var dbLoads atomic.Int32
	staleResultCh := make(chan PlaceDetail, 1)

	// 1) 조회 요청 A 시작: DB에서 구버전을 읽는 도중에 멈춰 세운다.
	go func() {
		detail, _ := repo.readDetailWithLoader(
			context.Background(),
			"place-1",
			"ko",
			func() (PlaceDetail, error) {
				dbLoads.Add(1)
				close(started) // A가 구버전 세대를 잡은 뒤 로더에 진입했음을 알림
				<-release      // 수정과 새 조회가 끝날 때까지 대기
				return PlaceDetail{ID: "place-1", Name: "옛날 카페"}, nil
			},
		)
		staleResultCh <- detail
	}()
	<-started

	// 2) 그사이 수정이 일어나 무효화(세대 증가)가 실행된다.
	require.NoError(t, repo.Invalidate(context.Background(), "place-1"))

	// 3) 새 조회 요청 C가 새 세대의 캐시를 최신 값으로 채운다.
	fresh, err := repo.readDetailWithLoader(
		context.Background(),
		"place-1",
		"ko",
		func() (PlaceDetail, error) {
			dbLoads.Add(1)
			return PlaceDetail{ID: "place-1", Name: "새 카페"}, nil
		},
	)
	require.NoError(t, err)
	require.Equal(t, "새 카페", fresh.Name)
	waitForInMemoryCache(t, repo)

	// 4) 이제 묶어 두었던 조회 요청 A를 풀어, 구버전을 뒤늦게 캐시에 쓰게 한다.
	close(release)
	require.Equal(t, "옛날 카페", (<-staleResultCh).Name)
	waitForInMemoryCache(t, repo)

	// 5) 다시 조회했을 때 DB를 치지 않고도 "새 카페"가 그대로 나와야 한다.
	again, err := repo.readDetailWithLoader(
		context.Background(),
		"place-1",
		"ko",
		func() (PlaceDetail, error) {
			dbLoads.Add(1)
			return PlaceDetail{}, errors.New("캐시 히트여야 함")
		},
	)
	require.NoError(t, err)
	require.Equal(t, "새 카페", again.Name)
	require.Equal(t, int32(2), dbLoads.Load())
}
```

이 테스트는 시간 지연 없이 `구버전 읽기 시작 → 무효화 → 신버전 적재 → 구버전 지연 적재 → 재조회` 순서를 매번 동일하게 실행한다. `DEL` 기반 구현에서는 5단계에서 `"옛날 카페"`가 반환되어 실패하지만, 세대 키 기반 구현에서는 4단계 쓰기가 구세대 슬롯으로 격리되므로 5단계가 캐시 히트로 `"새 카페"`를 반환한다.

---

## 세대 키 설계의 비용과 한계

세대 키와 취소 분리 컨텍스트에도 전제와 트레이드오프가 있다.

### 1. 매 읽기마다 버전 조회(1 RTT)와 해시 태그 집중
프로세스 인메모리 캐시(L1)에 값이 있더라도 최신 세대인지 확인하려면 분산 버전 저장소(Redis)에서 현재 `(gv, sv)`를 조회해야 한다. L1 캐시를 두어도 네트워크 왕복이 0이 되지는 않는다.

또한 `MGET` 1회로 두 키를 읽기 위해 `{place-detail}` 해시 태그를 쓰면 Redis Cluster에서 모든 매장 버전 키가 단일 해시 슬롯(하나의 샤드)에 집중된다. 조회 트래픽이 크게 늘어나 이 슬롯이 병목이 되면 개별 키를 여러 샤드로 분산시키고 파이프라이닝으로 병렬 조회하거나, 전역 버전을 짧은 주기로 로컬 캐싱하는 방식으로 조정해야 한다.

### 2. 버전 저장소 장애 시 일관성 경계
Redis가 일시적으로 응답하지 않을 때의 동작을 정해 두어야 한다.

- **읽기 경로**: 버전을 조회하지 못하면 로컬 캐시 값을 신뢰하지 않고 캐시를 우회(bypass)해 DB로 직접 폴백한다. 구버전 노출은 막지만 Redis 장애가 DB 부하로 이어질 수 있다.
- **쓰기 경로**: DB 커밋 후 버전 `INCR`이 재시도와 전역 폴백까지 모두 실패할 수 있다. 이미 커밋된 쓰기를 롤백할 수 없으므로 에러를 기록하고 해당 인스턴스 메모리에 미반영(dirty) 표시를 남겨 다음 읽기 시 버전 복구(repair)를 먼저 시도하게 한다.

다만 미반영 표시와 즉시 복구는 쓰기를 처리한 API 인스턴스 안에서만 동작한다. 다른 인스턴스들은 Redis에 버전 증가가 반영되거나 기존 캐시 TTL이 만료될 때까지 이전 세대 값을 내려줄 수 있다. 따라서 결제 잔액이나 재고 수량처럼 강한 일관성이 필수인 도메인에는 적합하지 않으며, 매장 정보나 카탈로그처럼 장애 시 짧은 stale 구간을 감수할 수 있는 조회 영역에 적합하다.

### 3. 구세대 엔트리의 메모리 점유
키를 삭제하지 않고 새 키로 전환하므로 구세대 엔트리는 TTL 만료나 LRU 제거 시점까지 캐시 메모리에 남는다. 수정 빈도가 낮고 조회 비중이 높은 상세 페이지에서는 부담이 작지만, 초당 수십 회 이상 갱신되는 데이터에서는 구세대 엔트리가 메모리를 빠르게 소모한다.

### 4. DB 커밋과 버전 증가 사이의 시간차
DB 커밋과 Redis `INCR`은 단일 분산 트랜잭션이 아니다. 커밋 완료 후 `INCR`이 끝나기 전 수 밀리초 사이에 들어온 조회는 이전 세대 키를 사용할 수 있다. 읽기 전용 레플리카(Read Replica)를 쓰는 환경에서는 복제 지연(replication lag)까지 겹쳐 새 세대 키에 구버전이 적재될 가능성도 남는다. 이 구간까지 차단하려면 쓰기 직후 일정 시간 동안 주 DB(Primary)로 읽기를 고정하는 별도 전략이 필요하다.

---

## 정리

DB 수정 이후 캐시에 이전 값이 남는 문제는 주로 요청 컨텍스트 취소 전파와 `DEL` 기반 조회-수정 경합에서 발생한다.

- DB 커밋 이후 실행되는 캐시 무효화는 `context.WithoutCancel`로 클라이언트 취소를 분리하고, 짧은 독립 타임아웃과 폴백 전용 타임아웃을 별도로 적용한다.
- 캐시 엔트리를 `DEL`로 지우는 대신 전역·개별 세대 번호를 캐시 키에 포함하면 지연된 구버전 조회가 최신 캐시를 덮어쓰는 경합을 구조적으로 차단할 수 있다.
- 읽기 경로에서 없는 버전 키를 생성하지 않도록 `0`으로 해석해 키 공간 팽창을 막고, 채널 동기화로 경합 시퀀스를 결정적 테스트로 검증한다.
- 매 읽기마다 발생하는 1 RTT, 해시 태그 집중, Redis 장애 시 인스턴스 간 일관성 경계, 구세대 메모리 점유, 커밋-증가 간 시간차를 도메인 특성에 맞게 감안해야 한다.
