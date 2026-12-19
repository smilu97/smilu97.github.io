---
title: "DB에는 저장됐는데 왜 화면에는 이전 값이 보일까?"
description: "Go 컨텍스트 취소 전파와 조회-수정 경합이 만들어내는 캐시 불일치의 원인을 짚고, 삭제 대신 세대(버전) 키로 전환해 경합을 차단한 설계와 테스트 전략을 정리한다."
topic: "Go · 캐시 동시성"
date: 2026-12-19T18:50:00+09:00
category: "기술"
order: 2
---

"방금 매장 이름을 바꿨는데, 앱 화면에는 여전히 옛날 이름이 떠요."

백엔드 개발자라면 한 번쯤 마주쳤을 법한 제보다. 습관처럼 DB부터 열어 본다. 새 이름이 멀쩡히 저장되어 있다. 이번에는 코드를 뒤진다. 수정 로직 끝에 캐시 무효화 함수도 꼬박꼬박 호출하고 있다. 심지어 로컬에서 똑같이 눌러 보면 보란 듯이 바로 바뀐다.

문제는 이런 버그가 "무효화 코드를 빼먹어서" 생기지 않는다는 데 있다. 무효화 코드는 분명 존재한다. 평상시에는 잘 돈다. 그러다 트래픽이 몰리거나 네트워크가 살짝 흔들리는 찰나에만, DB와 캐시가 슬그머니 다른 말을 하기 시작한다. 그리고 한 번 어긋난 캐시는 TTL이 끝날 때까지 뻔뻔하게 옛날 값을 내려준다.

이 글에서는 동네 매장의 상세 정보(이름, 주소, 카테고리, 진행 중인 혜택)를 다국어로 제공하는 가상의 API 서비스를 예로 들어, 그 미묘한 불일치가 어디서 새어 나오는지 두 가지 갈래로 짚어 본다. 본문에 등장하는 서비스 구조, 코드, 실행 타임라인은 실제 백엔드 캐시 문제를 설명하기 위해 재구성한 가상 사례다.

---

## 커밋은 끝났는데, 컨텍스트는 이미 죽어 있었다

Go로 서버를 짜다 보면 몸에 배는 습관이 하나 있다. 핸들러가 받은 `r.Context()`를 서비스 계층으로, DAO로, 캐시 계층으로 끝까지 한 줄로 흘려보내는 것이다. 클라이언트가 연결을 끊으면 불필요한 DB 쿼리도 같이 멈추니 대체로 좋은 습관이다.

함정은 **DB 쓰기가 막 끝난 바로 다음 줄**에 숨어 있다.

운영자가 매장 정보를 수정하고 저장 버튼을 누른다. 서버는 DB 트랜잭션을 열어 `UPDATE`를 실행하고 커밋까지 마친다. 그런데 응답이 내려가기 직전, 사용자가 브라우저 탭을 닫거나 모바일 통신이 잠깐 끊기거나 앞단 프록시의 타임아웃이 닿아 버린다. 그 순간 Go의 HTTP 서버는 요청 컨텍스트를 취소한다.

이제 다음 줄인 `InvalidatePlaceDetail(ctx, placeID)`가 실행된다. 이 함수가 요청에서 물려받은 `ctx`를 그대로 Redis 클라이언트에 넘기면 어떻게 될까. 이미 취소된 컨텍스트를 받은 네트워크 호출은 패킷을 보내 보지도 못한 채 `context.Canceled`를 뱉고 즉시 돌아온다.

```text
[클라이언트] --수정 요청--> [API 서버] --UPDATE & COMMIT--> [DB: 새 값 반영 완료]
      X (연결 종료 / 타임아웃)
                             ctx 취소됨!
                             |--Invalidate(ctx)--> [Redis]  X 실행 전에 즉시 취소
```

DB에는 이미 새 값이 영구히 남았는데, 캐시 무효화만 취소되어 건너뛴 셈이다. 트랜잭션을 되돌릴 수도 없다. 이미 커밋은 끝났다. 그렇다고 호출자에게 에러를 돌려줘 봤자 클라이언트는 이미 떠나고 없다. 남은 건 "새 값을 품은 DB"와 "옛날 값을 품은 캐시" 사이의 어긋난 세계뿐이다.

해법의 핵심은 **경계선을 긋는 것**이다. DB 커밋 이전까지는 요청 컨텍스트의 취소를 존중해도 된다. 커밋 전에 취소되면 트랜잭션이 롤백되니 상태가 깨지지 않는다. 하지만 일단 DB 커밋이 통과한 뒤의 후처리—캐시 무효화나 연관 인덱스 갱신—는 더 이상 "취소해도 괜찮은 요청의 일부"가 아니다. 이미 발생한 상태 변경을 마무리해야 하는 의무에 가깝다.

Go 1.21부터 표준 라이브러리에 들어온 `context.WithoutCancel`이 이 경계선에 정확히 들어맞는다.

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

여기서 눈여겨볼 디테일이 두 가지 있다.

첫째, `context.Background()` 대신 `context.WithoutCancel(ctx)`를 쓴다. 요청 컨텍스트에 실려 있던 트레이스 컨텍스트나 로거 필드를 잃지 않으면서 취소 신호와 데드라인만 떼어내기 위해서다. 대신 취소 고리를 끊었으니 반드시 짧은 타임아웃(`invalidationTimeout`)을 새로 묶어 주어야 무효화 호출이 영원히 매달리지 않는다.

둘째, 첫 번째 시도가 타임아웃으로 실패해 폴백(fallback) 경로로 넘어갈 때다. 만약 첫 시도에서 2초를 다 써버린 `bounded` 컨텍스트를 폴백 호출에 그대로 넘기면, 폴백 역시 시작하자마자 `context.DeadlineExceeded`로 죽어 버린다. 폴백에는 반드시 새 타임아웃 컨텍스트를 열어야 한다.

이런 경계 버그는 눈으로만 확인해서는 안심하기 어렵다. 실제로는 ORM의 커밋 직후 훅(예: GORM의 `After("gorm:commit_or_rollback_transaction")` 콜백)을 테스트에 걸어 두면 "DB 커밋이 끝나자마자 `cancel()`이 터지는 찰나"를 정확히 재현할 수 있다. 커밋 직후 컨텍스트가 취소된 상황에서도 캐시 버전이 올라가고, 다음 조회가 DB에서 새 값을 읽어 오는지 테스트로 못 박아 두는 것이다.

---

## `DEL`은 이미 출발한 응답을 멈추지 못한다

컨텍스트 취소 문제를 막고 나면 이제 안심해도 될까. 아쉽게도 더 교활한 경쟁 상태가 하나 더 남아 있다. 흔히 쓰는 캐시 전략—DB를 갱신한 뒤 캐시 키를 `DEL`로 지우는 방식—그 자체가 품고 있는 구조적 허점이다.

가상의 매장 `place-1`의 이름이 `"옛날 카페"`에서 `"새 카페"`로 바뀌는 순간을 느린 화면으로 돌려 보자.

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

수정 요청 B는 아무 잘못도 하지 않았다. DB에 커밋했고, 캐시 키도 지웠다. 조회 요청 A도 억울하다. 자신이 DB에서 값을 읽은 시점에는 `"옛날 카페"`가 진실이었다. 문제는 두 요청이 **같은 캐시 키 공간 위에서 시간 순서가 뒤집힌 채 교차했다**는 점이다.

`DEL` 명령은 "지금 이 순간 캐시에 들어 있는 값"만 지울 뿐, 이미 DB를 떠나 애플리케이션 메모리 안에서 날아오고 있는(in-flight) 낡은 조회 결과의 착륙까지 막아 주지는 못한다. 프로세스 내 인메모리 캐시(L1)와 분산 Redis(L2)를 함께 두거나, 캐시 적재를 비동기 고루틴으로 넘기는 구조라면 이 겹침 창은 생각보다 훨씬 자주 열린다.

---

## 지우지 않고, 세대를 갈아타는 캐시

이 경합을 구조적으로 끝내려면 질문을 바꿔야 한다. "어떻게 하면 낡은 캐시를 잘 지울까"가 아니라, **"어떻게 하면 낡은 조회 결과가 돌아와도 새 요청들이 보는 자리에 앉지 못하게 할까"**다.

답은 의외로 단순하다. 캐시 엔트리를 직접 지우지 않고, **세대(버전) 번호를 캐시 키의 일부로 새겨 넣는 것**이다.

매장 상세 조회 캐시 키에 두 층위의 버전을 붙인다고 생각해 보자.

- **전역 버전(`gv`)**: 어느 매장이 영향받았는지 특정할 수 없는 광범위 변경(예: 여러 매장에 걸친 공통 정책 변경, 혜택의 대상 매장 이전 등)이 일어났을 때 올리는 세대 번호.
- **개별 매장 버전(`sv`)**: 특정 매장의 이름·혜택·카테고리만 바뀌었을 때 해당 매장만 올리는 세대 번호.

여기에 프로세스 내부 인메모리 캐시(L1)를 쓴다면, 분산 버전과 별개로 로컬 세대(`lg`, `ls`)까지 붙여 키를 조립한다.

```text
분산 캐시 키:  place-detail:ko:place-1:v1:gv1:sv2
로컬 캐시 키:  place-detail:ko:place-1:v1:gv1:sv2:lg1:ls2
```

이제 앞서 보았던 조회 A와 수정 B의 경합을 이 구조 위에서 다시 돌려 보자.

1. 조회 A가 시작하면서 버전 저장소에서 `(gv=1, sv=1)`을 읽는다. A가 사용할 키는 `...:gv1:sv1`로 확정된다.
2. A가 DB에서 `"옛날 카페"`를 읽고 잠깐 멈칫하는 사이, 수정 B가 DB를 `"새 카페"`로 커밋하고 `place-1`의 버전을 `sv=2`로 올린다(`INCR`).
3. 새로운 조회 C가 들어온다. C는 버전 `(gv=1, sv=2)`를 읽는다. 캐시 키 `...:gv1:sv2`는 비어 있으므로 DB에서 `"새 카페"`를 읽어 `...:gv1:sv2`에 채운다.
4. 그제야 깨어난 조회 A가 손에 들고 있던 `"옛날 카페"`를 캐시에 기록한다. 하지만 A가 기록하는 곳은 **`...:gv1:sv1`**이다.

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

구버전은 덮어쓰지 못하고 자기 세대의 슬롯에 조용히 묻힌다. 별도의 분산 락으로 읽기와 쓰기를 줄 세울 필요도 없고, `ko`/`en` 같은 다국어 파생 키나 조회 옵션별 키를 일일이 추적해 지울 필요도 없다. `place-1`의 `sv`만 하나 올리면 `place-1`에 매달린 모든 언어·옵션의 캐시가 한 번에 논리적으로 만료되면서도, 아무 상관 없는 `place-2`의 캐시는 따뜻하게 유지된다.

구현할 때 실제로 중요해지는 세부 설계 몇 가지를 Go 코드로 옮겨 보면 다음과 같다.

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

마지막 주석 부분이 은근히 중요하다. 처음 설계할 때는 "버전 키가 없으면 `SETNX`로 1을 초기화해 두자"고 생각하기 쉽다. 하지만 공개 API에서 누군가 존재하지 않는 임의의 `placeID`를 수십만 번 찔러 넣으면, 읽기 요청만으로 Redis와 로컬 맵에 존재하지도 않는 매장의 버전 키가 무한정 쌓인다. **읽기 경로는 키가 없으면 그냥 `0`으로 해석하고 아무것도 쓰지 않는다.** 첫 번째 실제 수정이 일어날 때 `INCR`이 `0`을 `1`로 바꾸면 그걸로 충분하다.

---

## 채널 두 개로 경합을 멈춰 세우기

경쟁 상태 버그를 고쳤다고 말하려면, 그 경합을 테스트 안에서 결정적으로 재현할 수 있어야 한다. `time.Sleep(50 * time.Millisecond)` 같은 코드에 기대면 CI 머신이 느릴 때만 깨지는 불신덩어리 테스트가 된다.

Go에서는 채널 두 개(`started`, `release`)만으로 앞서 그린 시퀀스 다이어그램을 그대로 얼려 놓고 검증할 수 있다.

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

이 테스트는 단 1밀리초도 잠들지 않는다. 대신 우리가 가장 두려워하는 실행 순서—`구버전 읽기 시작 → 무효화 → 신버전 적재 → 구버전 지연 적재 → 재조회`—를 매번 똑같이 강제한다. `DEL` 기반 캐시에서 이 테스트를 돌리면 5번 단계에서 여지없이 `"옛날 카페"`가 튀어나와 실패한다. 세대 키 기반에서는 4번의 쓰기가 구세대 슬롯으로 격리되므로 5번이 캐시 히트로 `"새 카페"`를 돌려준다.

---

## 버전 키가 공짜는 아니다

세대 키 방식과 취소 분리 컨텍스트는 많은 문제를 깔끔하게 접어 주지만, 만능열쇠는 아니다. 이 설계가 암묵적으로 기대고 있는 전제와 한계를 분명히 알고 써야 한다.

### 1. 매 읽기마다 버전 저장소 왕복(1 RTT)과 해시 태그 집중
프로세스 인메모리 캐시에 값이 들어 있더라도, 그 값이 최신 세대인지 확인하려면 결국 분산 버전 저장소(Redis)에서 현재 `(gv, sv)`를 한 번 물어봐야 한다. L1 캐시가 있어도 네트워크 왕복이 완전히 0이 되지는 않는다는 뜻이다.

여기에 `MGET`으로 두 키를 한 번에 읽기 위해 `{place-detail}` 해시 태그를 묶어 두면, Redis Cluster에서 모든 매장의 버전 키가 **단일 해시 슬롯(하나의 샤드)**에 모이게 된다. 조회 트래픽이 지금보다 몇 자릿수 커지는 규모에서는 그 슬롯이 먼저 병목이 될 수 있다. 그때는 개별 키를 샤드별로 분산시키고 파이프라이닝으로 2개 샤드를 병렬 조회하거나, 전역 버전을 짧은 주기로 로컬 캐싱하는 쪽으로 타협점을 다시 잡아야 한다.

### 2. 버전 저장소 자체가 흔들릴 때의 일관성 경계
Redis가 일시적으로 응답하지 않으면 어떻게 대응할 것인가.

- **읽기 경로**: 버전을 읽지 못하면 로컬 캐시에 남아 있는 값을 믿지 않고 **캐시를 우회(bypass)해 DB로 직접 폴백**한다. 낡은 값을 보여주는 사고는 막지만, Redis 장애가 곧장 DB 부하로 번질 수 있다는 대가를 치른다.
- **쓰기 경로**: DB 커밋은 끝났는데 버전 `INCR`이 재시도와 전역 폴백까지 모두 실패할 수 있다. 이미 커밋된 수정을 에러로 뒤집기보다는, 에러를 기록하고 해당 인스턴스 메모리에 "미반영(dirty) 세대" 표시를 남겨 두어 다음 읽기가 들어올 때 먼저 버전 복구(repair)를 시도하게 만들 수 있다.

하지만 여기서 중요한 분산 한계가 드러난다. **미반영(dirty) 표시와 즉각 복구는 쓰기를 처리한 바로 그 API 인스턴스 안에서만 작동한다.** 클러스터에 떠 있는 다른 인스턴스들은 Redis에 버전 증가가 실제로 반영되기 전까지(또는 TTL이 만료되기 전까지) 이전 세대 캐시를 정상 값으로 믿고 내려줄 수 있다. 강한 일관성이 절대 조건인 결제 잔액이나 재고 수량 같은 영역에 이 패턴을 그대로 쓰면 안 되는 이유다. 매장 소개나 카탈로그처럼 "극단적 장애 시 짧은 stale 창은 감수하되 평소에는 정합성과 속도를 챙기는" 도메인에 어울리는 타협이다.

### 3. 버려진 구세대 엔트리의 메모리 점유
키를 지우지 않고 갈아타는 방식이므로, 이전 세대의 캐시 엔트리는 TTL이 다하거나 LRU 정책에 밀려날 때까지 메모리에 남아 있다. 수정이 드물고 조회가 압도적으로 많은 상세 페이지라면 부담이 미미하지만, 초당 수십 번씩 갱신되는 데이터라면 구세대 찌꺼기가 캐시 메모리를 금방 잠식한다.

### 4. DB 커밋과 버전 증가 사이의 아주 좁은 틈
아무리 컨텍스트를 분리하고 세대 키를 써도, DB 커밋 시점과 Redis `INCR` 시점은 하나의 분산 트랜잭션이 아니다. 커밋이 끝나고 `INCR`이 완료되기 전의 수 밀리초 사이에 들어온 조회는 여전히 이전 세대 키로 묶일 수 있고, 만약 읽기 전용 레플리카(Read Replica)를 둔 환경이라면 복제 지연(replication lag)까지 겹쳐 새 세대 키에 구버전 데이터가 채워질 여지도 남는다. 이 영역까지 닫으려면 변경 직후 일정 시간 동안 주 DB(Primary)로 읽기를 고정하는 등의 별도 전략이 필요하다.

---

캐시 무효화가 유난히 어렵게 느껴지는 이유는, 우리가 자꾸 캐시를 "지우개로 지울 수 있는 칠판"처럼 생각하기 때문이다. 동시성 환경에서 캐시는 칠판이라기보다 여러 작업자가 각기 다른 시점의 스냅샷을 들고 뛰는 우체국에 가깝다. 요청이 취소되는 순간에 무효화가 떨어져 나가지 않도록 컨텍스트의 수명을 나누고, 뒤늦게 도착한 편지가 새 사서함을 덮어쓰지 못하도록 세대를 갈라 두는 것. 거기에 더해 버전 저장소가 흔들릴 때 어디까지가 우리가 감당하는 일관성의 경계인지 솔직하게 선을 그어 두는 것이, "저장했는데 왜 안 바뀌죠?"라는 제보를 잠재우는 현실적인 출발점이다.
