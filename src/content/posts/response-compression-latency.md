---
title: "API 응답을 압축했는데 왜 여전히 느릴까"
description: "큰 JSON 카탈로그 응답에 gzip 압축을 적용해 전송량을 90% 가까이 줄였는데도 p95 지연 목표에 닿지 못했던 성능 검증 과정과, 성공률 100%의 함정 및 원인 해석의 경계를 정리한다."
topic: "Go · 성능 최적화"
date: 2026-12-19T18:50:00+09:00
category: "기술"
order: 5
---

외부 판매 채널과 연동하는 상품 카탈로그 읽기 API의 성능을 개선하면서 N+1 SQL 쿼리를 일괄 조회로 정리하고 중복 상세 조회를 제거했다. 그러나 목표 부하(40 RPS, p95 1,500ms 이하)를 걸면 응답 지연 꼬리가 여전히 2~4초대까지 늘어졌다.

응답 본문을 확인해 보니 옵션과 일정 메타데이터가 포함된 JSON 크기가 요청당 110~130KB에 달했다. 한글 설명과 반복 JSON 키가 많아 선택적 gzip 압축을 적용했고, 실제 응답 크기가 124KB에서 11KB로 약 90% 줄었다. 하지만 같은 부하 테스트를 다시 실행한 결과 1,200건 모두 HTTP 200을 반환했음에도 p95 지연은 오히려 늘어나고 목표 처리량에도 도달하지 못했다.

이 글은 선택적 gzip 구현 점검, 압축 여부와 실행 용량(컨테이너 스펙)을 조합한 4단계 비교 실험, 성공률 100% 뒤에 숨은 Coordinated Omission 문제, 그리고 실험 결과의 해석 한계와 추가 계측 항목을 정리한다. 본문의 API 시나리오, 인프라 사양, 부하 조건, 측정 수치는 실제 성능 검증 경험을 바탕으로 재구성한 가상·합성 데이터다.

---

## 선택적 gzip 압축 구현 원칙과 검증

압축을 적용했는데도 지연이 줄지 않으면 구현 자체의 비효율부터 확인해야 한다. 전역 gzip 미들웨어를 그대로 붙이면 작은 에러 응답이나 스트리밍 응답까지 압축 대상이 되고, 요청마다 기본 압축 레벨(level 6)로 새 `gzip.Writer`를 할당해 CPU와 GC 부담을 키울 수 있다.

가상의 카탈로그 읽기 핸들러에 적용한 구현 원칙은 네 가지다.

1. **적용 범위 제한**: 큰 JSON을 반환하는 카탈로그·일정 읽기 GET 성공 응답에만 적용한다. 인증 오류, 비즈니스 오류, 쓰기 응답, 스트리밍 응답은 제외한다.
2. **최소 크기와 실익 확인**: 본문이 1KiB(1,024바이트) 이상이고 압축 결과가 원본보다 실제로 작을 때만 `Content-Encoding: gzip`을 설정한다.
3. **속도 우선 레벨과 풀링**: JSON 텍스트는 `gzip.BestSpeed`(level 1)만으로도 압축률 대부분을 확보하면서 CPU 비용을 낮출 수 있다. `gzip.Writer`는 내부 버퍼가 크므로 `sync.Pool`로 재사용하되, 반납 전 `Reset(io.Discard)`를 호출해 이전 응답 버퍼 참조를 끊는다.
4. **HTTP 협상과 캐시 계약 유지**: `Accept-Encoding`의 품질값(`q=0`, 와일드카드 `*`, 잘못된 `q` 값)을 해석하고 `Vary: Accept-Encoding` 헤더를 추가한다. 실시간 재고가 포함된 응답이므로 응답 캐싱을 도입하지 않고 기존 `Cache-Control: no-store`와 `Content-Type` 헤더를 그대로 유지한다.

이를 단순화한 Go 코드는 다음과 같다.

```go
package cataloghttp

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

const minCompressBytes = 1024

var gzipWriterPool = sync.Pool{
	New: func() any {
		w, err := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
		if err != nil {
			panic(err)
		}
		return w
	},
}

// WriteCompressedJSON은 큰 읽기 JSON 응답만 선택적으로 gzip 압축해 내려준다.
func WriteCompressedJSON(w http.ResponseWriter, r *http.Request, payload any) {
	w.Header().Add("Vary", "Accept-Encoding")

	raw, err := json.Marshal(payload)
	if err != nil {
		http.Error(w, "marshal error", http.StatusInternalServerError)
		return
	}

	body := raw
	if len(raw) >= minCompressBytes && acceptsGzip(r.Header.Values("Accept-Encoding")) {
		var buf bytes.Buffer
		gz := gzipWriterPool.Get().(*gzip.Writer)
		gz.Reset(&buf)
		_, writeErr := gz.Write(raw)
		closeErr := gz.Close()
		gz.Reset(io.Discard) // 응답 버퍼 참조 해제
		gzipWriterPool.Put(gz)

		if writeErr == nil && closeErr == nil && buf.Len() < len(raw) {
			body = buf.Bytes()
			w.Header().Set("Content-Encoding", "gzip")
		}
	}

	w.Header().Del("Content-Length")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

func acceptsGzip(headers []string) bool {
	wildcard := false
	for _, h := range headers {
		for _, item := range strings.Split(h, ",") {
			parts := strings.Split(item, ";")
			enc := strings.TrimSpace(parts[0])
			if !strings.EqualFold(enc, "gzip") && enc != "*" {
				continue
			}
			q := 1.0
			for _, param := range parts[1:] {
				k, v, ok := strings.Cut(strings.TrimSpace(param), "=")
				if strings.EqualFold(k, "q") {
					parsed, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
					if !ok || err != nil {
						q = 0
					} else {
						q = parsed
					}
				}
			}
			accepted := q > 0 && q <= 1
			if strings.EqualFold(enc, "gzip") {
				return accepted
			}
			wildcard = accepted
		}
	}
	return wildcard
}
```

단위 테스트와 병렬 HTTP 테스트에서 압축 해제 후 바이트 일치, `q=0` 거절, 작은 응답 미압축, 인증 오류 미압축, `sync.Pool` 동시성 안전(`-race`)을 모두 확인했다.

---

## 압축 여부와 실행 용량 조합별 부하 실험 결과

구현에 문제가 없다면 다음은 변수를 나눠 비교하는 실험이다. 동일한 애플리케이션 이미지와 부하 조건(목표 40 RPS, 혼합 부하 1,200건, 통과 기준 오류 0건 및 p95 ≤ 1,500ms)을 고정하고, 압축 여부와 컨테이너 실행 용량(Profile S, Profile M)만 변경해 비교했다. Profile S와 Profile M은 CPU와 메모리 할당량만 두 배 차이고, DB·로드밸런서·애플리케이션 코드는 같다. 아래 표는 가상 실험의 합성 수치다.

| 실험 단계 | 조건 (이미지 / 스펙) | 대표 응답 크기 | 실제 도착률 (목표 40) | 성공률 (HTTP 200) | 혼합 p95 응답시간 | 판정 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **1단계** | 압축 없음 / Profile S | ~124 KB | 36.4 RPS | 100.0% | 2,410 ~ 3,890 ms | 실패 |
| **2단계** | 압축 없음 / Profile M (임시) | ~124 KB | 38.9 RPS | 93.0% (84건 오류) | 측정 의미 훼손 | 실패 |
| **3단계** | **gzip 적용** / Profile S | **~11 KB** | **33.8 RPS** | **100.0%** | **2,620 ~ 4,410 ms** | **실패** |
| **4단계** | **gzip 적용** / Profile M | **~11 KB** | **40.0 RPS** | **100.0%** | **215 ~ 380 ms** | **통과** |

결과에서 주목할 지점은 두 곳이다.

1. **2단계(압축 없음 / Profile M)**: 실행 용량만 늘리자 응답 헤더까지의 시간은 줄었지만, 큰 본문을 끝까지 수신하는 구간에서 지연과 오류가 발생해 1,200건 중 84건이 실패했다. 서버가 더 빠른 속도로 큰 응답을 밀어내면서 전송·수신 경로가 불안정해진 것이다.
2. **3단계에서 4단계로의 변화**: gzip을 적용하자 응답 크기가 90% 이상 줄고 2단계의 수신 오류도 사라졌다. 그러나 Profile S에서는 실제 도착률이 36.4 RPS에서 33.8 RPS로 떨어지고 p95도 4초를 넘겼다. 반대로 동일한 이미지를 그대로 Profile M에서 실행한 4단계에서는 도착률이 40.0 RPS에 도달했고 p95가 215~380ms로 내려갔다. 이상치를 제거하지 않은 최악 단일 표본도 900ms 미만이었다.

---

## 성공률 100%와 조율된 누락(Coordinated Omission)

3단계는 1,200건 모두 HTTP 200 OK를 반환했고 타임아웃도 0건이었다. 에러율만 보면 정상처럼 보이지만, 목표 처리량인 40 RPS를 실제로 소화하지 못했으므로 실패다.

고정된 워커 수(예: 48개)로 요청을 보내는 부하 생성기는 서버 응답이 느려지면 워커가 이전 응답을 기다리느라 다음 요청을 제때 전송하지 못해 스스로 도착률을 낮춘다. 성능 측정에서 말하는 Coordinated Omission(조율된 누락)과 맞닿아 있는 현상이다.

```text
[부하 생성기: 목표 40 RPS · 워커 48개]
        │  응답 지연 3~4초로 워커 점유
        ▼
[실제 도착률 33.8 RPS로 하락 (목표 대비 15% 증발)]
        │
        ▼
[서버는 33.8 RPS를 에러 없이 처리 → HTTP 200 = 100%]
        │
        ▼
[실제 결과: 목표 처리량 미달 + p95 4.4초로 SLA 실패]
```

따라서 부하 테스트 결과는 성공률 단독이 아니라 네 가지 지표를 함께 판정해야 한다.

1. **실제 도착률(Achieved Rate)과 완료율(Completion Rate)**: 목표 40 RPS 대비 33.8 RPS만 유입되었다면 40 RPS 부하를 검증한 결과가 아니다.
2. **성공률(HTTP 200 및 스키마 정합성)**: 에러 발생은 지연 수치와 무관한 즉시 실패 조건이며, 압축 해제 후 JSON 응답이 최적화 전과 바이트 단위로 일치하는지도 확인해야 한다.
3. **꼬리 지연(p95 / p99)과 최악 표본(Max)**: 평균(mean)과 중앙값(p50)은 포화 직전의 지연을 가린다. 워밍업이나 일시적 이상치라는 이유로 느린 표본을 임의로 제외하면 측정 신뢰도가 깨진다.
4. **실패한 비교군의 보존**: 2단계처럼 실패한 비교 실험도 삭제하지 않고 기록해 두어야 "압축 없이 스펙만 올렸을 때의 결과"를 근거로 제시할 수 있다.

---

## 결과 해석의 경계와 미통제 변수

3단계(Profile S, p95 ~4.4s)와 4단계(Profile M, p95 ~0.38s)의 차이만 보고 "gzip 압축이 CPU를 많이 써서 소형 스펙에서 CPU 병목이 발생했다"고 단정하면 과잉 해석이다. 컨테이너 실행 용량 변경은 단일 변수 통제가 아니기 때문이다.

Profile S에서 Profile M으로 바꿀 때는 여러 실행 환경 변수가 동시에 변한다.

- **CPU 쿼터와 CFS 쓰로틀링 여유**
- **Go 런타임의 `GOMAXPROCS`와 고루틴 스케줄링 병렬성**
- **메모리 상한과 GC 페이싱(힙 여유에 따른 GC 빈도)**

gzip 자체도 네트워크 전송량과 소켓·프록시 점유 시간을 줄이는 대신, 서버 내부에서 `json.Marshal` 버퍼 처리와 deflate 연산·메모리 대역폭 비용을 추가하는 트레이드오프를 가진다. 2단계에서 본문 수신 오류가 나고, 3단계에서 p95가 실패하고, 4단계에서만 통과했다는 사실은 압축 단독 효과나 CPU 단독 효과가 아니라 두 변경의 결합 결과만 보여준다.

이 실험만으로 분리하지 못한 변수는 다음과 같다.

- **직렬화 대 압축 비중**: 120KB JSON을 `encoding/json`으로 마샬링하는 시간과 `gzip.BestSpeed`로 압축하는 시간이 각각 얼마인지 분리 측정하지 않았다.
- **메모리 할당과 GC 정지**: `gzip.Writer`는 풀링했지만 요청마다 생기는 `json.Marshal` 바이트 슬라이스와 `bytes.Buffer`가 Profile S 메모리 한도에서 GC를 얼마나 유발했는지 분리하지 않았다.
- **DB 커넥션 풀 대기 통계 해석 주의**: Go `database/sql`의 누적 대기 카운터 변화량(delta)은 해당 구간에 동시 실행된 모든 고루틴의 합산치다. 이를 개별 요청의 대기 시간으로 해석하거나 요청별로 다시 합산하면 수치가 왜곡된다.
- **단기 부하 실험의 한계**: 1분 미만 집중 부하 1회 통과는 즉각적인 포화 여부만 확인하며, 수 시간 지속되는 장기 부하(soak test)나 테스트 데이터보다 큰 상품 응답 구성까지 보증하지 않는다.

---

## 원인을 분리하기 위한 추가 계측 항목

Profile M 개선의 주된 기여 요인을 입증하려면 실행 용량 변경 외에 다음 분리 계측이 필요하다.

1. **구간별 서버 타이밍 분해**: 단일 요청 안에서 `DB 조회`, `JSON 마샬링`, `gzip 압축`, `소켓 쓰기 완료` 네 구간의 p95를 분리 기록한다. 압축이 2ms이고 마샬링이 80ms라면 최적화 대상이 달라진다.
2. **부하 중 프로파일링**: 3단계(Profile S 포화 구간)에서 Go `pprof`의 CPU, heap/allocs, mutex/block 프로파일과 `go tool trace`를 수집해 CPU 연산, CFS 쓰로틀링(`nr_throttled`), GC 어시스트, 락 대기 중 어느 요인이 지배적인지 확인한다.
3. **CPU와 메모리의 독립 변경**: CPU는 고정하고 메모리만 늘린 대조군과 메모리는 고정하고 CPU만 늘린 대조군을 분리해 GC 영향과 연산·스케줄링 영향을 가른다.
4. **오픈루프(Open-Loop) 부하 생성**: 워커 지연과 무관하게 목표 RPS로 도착률을 유지하는 부하 모델을 함께 실행해 포화 시점의 실제 큐잉 지연을 확인한다.

---

## 정리

큰 JSON 응답에 압축을 적용해 전송량을 90% 줄여도 실행 용량이나 서버 내부 연산·메모리 여건이 맞지 않으면 목표 지연과 처리량을 달성하지 못할 수 있다.

- 선택적 gzip은 큰 읽기 성공 응답에 한정해 적용하고, 최소 크기 임계치, `gzip.BestSpeed`, `sync.Pool`과 `Reset(io.Discard)`, `Accept-Encoding` 및 `Vary` 계약을 지켜 구현한다.
- 부하 테스트 판정은 HTTP 200 성공률만으로 내리지 않고 실제 도착률, 스키마·바이트 정합성, p95/p99/Max 지연, 실패 비교군을 함께 기록한다.
- 컨테이너 스펙 변경은 CPU·`GOMAXPROCS`·메모리·GC가 동시에 바뀌는 복합 변화이므로, 단일 병목 원인을 단정하지 않고 구간별 타이밍·`pprof`·독립 스펙 실험으로 증명 범위를 구분해야 한다.
