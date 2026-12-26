---
title: "Go http.Client 커넥션 재사용이 조용히 깨지는 세 가지 조건 — bodyEOFSignal, json.Decoder 512B 경계, MaxIdleConnsPerHost=2"
description: "Go 1.24.6 net/http와 encoding/json 소스코드를 따라가며 resp.Body.Close()만 호출할 때, json.Decoder가 512바이트 경계에서 멈출 때, 그리고 DefaultTransport의 호스트당 유휴 커넥션 기본값(2) 때문에 TCP 커넥션 재사용이 무너지는 원인을 httptrace 실측과 함께 정리한다."
topic: "Go · 네트워크"
date: 2026-12-26T21:00:00+09:00
category: "기술"
---

Go의 `http.Client`는 기본 설정만으로 HTTP/1.1 Keep-Alive 커넥션 풀링을 제공한다. 핸들러 코드에서도 습관처럼 `defer resp.Body.Close()`를 적어 두고, `http.DefaultTransport`의 `MaxIdleConns`가 `100`이라는 문서만 보면 별도 튜닝 없이도 커넥션이 잘 재사용될 것처럼 보인다.

하지만 실제 HTTP/1.1 업스트림 호출에서는 코드에 명백한 오류가 없는데도 요청마다 TCP 커넥션이 새로 열리고 닫히는 상황이 자주 발생한다. 로컬 단위 테스트에서는 상태 코드나 응답 본문 검증이 모두 통과하기 때문에, 동시 트래픽이 올라가 `TIME_WAIT` 소켓이 쌓이거나 TLS 핸드셰이크 지연이 커진 뒤에야 커넥션 재사용이 깨져 있었다는 사실이 드러나기 쉽다.

이 글은 Go 1.24.6 표준 라이브러리의 [`net/http/transport.go`](https://github.com/golang/go/blob/go1.24.6/src/net/http/transport.go)와 [`encoding/json/stream.go`](https://github.com/golang/go/blob/go1.24.6/src/encoding/json/stream.go) 1차 소스코드, 그리고 로컬 루프백 기반 [`net/http/httptrace`](https://pkg.go.dev/net/http/httptrace) 실측 결과를 바탕으로 다음 네 가지를 정리한다.

1. `resp.Body.Close()`만 호출했을 때 `persistConn.readLoop()`가 커넥션을 유휴 풀에 되돌리지 않고 폐기하는 내부 경로
2. `json.NewDecoder(resp.Body).Decode(&v)`가 작은 응답에서는 멀쩡히 재사용되다가 정확히 **512바이트 경계 + 개행 문자** (513바이트)에서 커넥션 재사용률 0%로 무너지는 구조
3. `http.DefaultTransport`의 `MaxIdleConns: 100`과 달리 호스트당 유휴 상한(`DefaultMaxIdleConnsPerHost`)이 `2`로 묶여 동시 요청에서 커넥션이 반복 폐기되는 메커니즘
4. 무조건적인 `io.Copy(io.Discard, resp.Body)`가 대형 에러 응답에서 역효과를 내는 이유와 상한을 둔 드레인(`io.CopyN`) 기준

---

## `resp.Body.Close()`만으로는 커넥션이 반환되지 않는 이유

HTTP/1.1 지속 연결(persistent connection, [RFC 9112 Section 9.3](https://datatracker.ietf.org/doc/html/rfc9112))은 하나의 TCP 스트림 위에 요청과 응답을 순차적으로 이어 붙인다. 앞선 응답의 바이트 스트림이 끝까지 소비되지 않은 상태에서 같은 소켓으로 다음 요청을 보내면, 이전 응답의 잔여 바이트가 다음 응답의 헤더로 잘못 해석되는 프레이밍 오염이 발생한다.

Go의 [`net/http`](https://pkg.go.dev/net/http)는 이 문제를 `persistConn.readLoop()`와 `bodyEOFSignal` 래퍼로 제어한다. Go 1.24.6 `src/net/http/transport.go`의 핵심 분기는 다음과 같다.

```go
// src/net/http/transport.go (Go 1.24.6, readLoop 내부)
hasBody := rc.treq.Request.Method != "HEAD" && resp.ContentLength != 0

if !hasBody || bodyWritable {
    alive = alive &&
        !pc.sawEOF &&
        pc.wroteRequest() &&
        tryPutIdleConn(rc.treq)
    ...
    continue
}

waitForBodyRead := make(chan bool, 2)
body := &bodyEOFSignal{
    body: resp.Body,
    earlyCloseFn: func() error {
        waitForBodyRead <- false
        <-eofc
        return nil
    },
    fn: func(err error) error {
        isEOF := err == io.EOF
        waitForBodyRead <- isEOF
        if isEOF {
            <-eofc
        }
        return err
    },
}
```

여기서 두 가지 경로가 갈린다.

- **`Content-Length == 0` 또는 `HEAD` 요청(`!hasBody`)**: 읽어야 할 본문이 없으므로 `readLoop`는 `resp`를 호출자에게 넘기기 전에 이미 `tryPutIdleConn`을 호출해 소켓을 유휴 풀로 되돌린다. `204 No Content`나 빈 본문으로만 테스트할 때 재사용 문제가 드러나지 않는 이유다.
- **본문이 있는 응답(`hasBody == true`)**: `readLoop`는 `resp.Body`를 `bodyEOFSignal`로 감싼 뒤 `waitForBodyRead` 채널에서 `bool` 신호가 올 때까지 대기한다.

`bodyEOFSignal.Close()`의 구현을 보면 `io.EOF`를 본 적이 있는지 여부가 커넥션의 생사를 결정한다.

```go
// src/net/http/transport.go (Go 1.24.6)
func (es *bodyEOFSignal) Close() error {
    es.mu.Lock()
    defer es.mu.Unlock()
    if es.closed {
        return nil
    }
    es.closed = true
    if es.earlyCloseFn != nil && es.rerr != io.EOF {
        return es.earlyCloseFn()
    }
    err := es.body.Close()
    return es.condfn(err)
}
```

호출자가 본문을 끝까지 읽지 않고 `resp.Body.Close()`를 부르면 `es.rerr`가 `io.EOF`가 아니므로 `earlyCloseFn()`이 실행된다. `earlyCloseFn()`은 `waitForBodyRead`에 `false`를 보내고, 이를 받은 `readLoop`는 `alive = alive && bodyEOF && ...` 평가 결과 `alive = false`가 되어 `tryPutIdleConn`을 호출하지 않은 채 루프를 빠져나가며 TCP 소켓을 닫는다.

```mermaid
flowchart TD
    A["persistConn.readLoop() 응답 헤더 수신"] --> B{"hasBody 여부 확인 (HEAD 아니며 ContentLength != 0)"}
    B -->|"false (204, 빈 응답)"| C["즉시 tryPutIdleConn() 호출"]
    B -->|"true (본문 존재)"| D["bodyEOFSignal 래핑 후 waitForBodyRead 대기"]
    D --> E{"Close() 전 Read()가 io.EOF 도달?"}
    E -->|"예 (fn 실행)"| F["waitForBodyRead <- true"]
    E -->|"아니오 (earlyCloseFn 실행)"| G["waitForBodyRead <- false"]
    F --> H{"tryPutIdleConn() 유휴 풀 여유 확인"}
    H -->|"여유 있음 또는 대기자 전달"| I["TCP 커넥션 재사용"]
    H -->|"errTooManyIdleHost"| J["pconn.close() 커넥션 폐기"]
    G --> J
```

실무에서 이 경로를 가장 흔하게 밟는 코드는 에러 상태 조기 반환이다.

```go
resp, err := client.Do(req)
if err != nil {
    return err
}
defer resp.Body.Close()

if resp.StatusCode != http.StatusOK {
    // 에러 본문을 읽지 않고 바로 반환하면 earlyCloseFn이 실행되어 소켓이 닫힌다.
    return fmt.Errorf("unexpected status: %d", resp.StatusCode)
}
```

상태 코드만 확인하고 본문을 읽지 않거나, `4xx`/`5xx` JSON 에러 응답을 버리고 바로 리턴하면 매 요청마다 소켓이 폐기된다.

---

## `json.NewDecoder(resp.Body).Decode()`와 512바이트 경계 함정

본문을 읽었으니 안전하다고 생각하기 쉬운 패턴이 `json.NewDecoder(resp.Body).Decode(&dst)`다. 실제로 작은 JSON 응답으로 테스트해 보면 `Decode()` 뒤에 `resp.Body.Close()`만 호출해도 커넥션이 정상 재사용되는 경우가 많다. 그런데 응답 크기가 특정 경계에 걸리면 이야기가 달라진다.

Go 1.24.6 `src/encoding/json/stream.go`의 `Decoder.refill()` 메서드를 보면 최초 읽기 버퍼 크기가 `const minRead = 512`로 고정되어 있다.

```go
// src/encoding/json/stream.go (Go 1.24.6)
const minRead = 512
if cap(dec.buf)-len(dec.buf) < minRead {
    newBuf := make([]byte, len(dec.buf), 2*cap(dec.buf)+minRead)
    copy(newBuf, dec.buf)
    dec.buf = newBuf
}

n, err := dec.r.Read(dec.buf[len(dec.buf):cap(dec.buf)])
```

Go 서버가 `json.NewEncoder(w).Encode(v)`로 응답을 쓰면 JSON 객체 뒤에 개행 문자 `\n` 1바이트가 붙는다. 이때 응답 크기에 따라 두 가지 다른 일이 벌어진다.

- **응답 전체가 512바이트 미만일 때 (예: 27바이트)**: 첫 `dec.r.Read(buf[0:512])` 한 번에 본문 전체와 `\n`까지 읽히면서 `net/http`가 `io.EOF`를 반환한다. `bodyEOFSignal.rerr`가 `io.EOF`로 기록되므로, 뒤이어 `Close()`를 불러도 커넥션이 재사용된다.
- **JSON 본문이 정확히 512바이트이고 뒤에 `\n`이 붙어 총 513바이트일 때**: 첫 `Read(buf[0:512])`는 512바이트(`{...}`)를 채우고 `err == nil`을 반환한다. `json.Decoder`는 512번째 바이트의 닫는 중괄호 `}`에서 완전한 JSON 값 하나를 파싱했다고 판단하고 추가 `Read()` 없이 즉시 `Decode()`를 끝낸다. 남은 1바이트(`\n`)가 `resp.Body`에 남아 있으므로 `es.rerr`는 `nil` 상태이고, 이어지는 `resp.Body.Close()`는 `earlyCloseFn()`을 호출해 커넥션을 폐기한다.

```mermaid
sequenceDiagram
    participant Caller as 호출자 (json.Decoder)
    participant Body as bodyEOFSignal (513B 응답)
    participant ReadLoop as persistConn.readLoop

    Caller->>Body: Read(512B 버퍼)
    Body-->>Caller: 512B JSON 반환 (err=nil, 1B 개행 잔여)
    Note over Caller: 닫는 중괄호 인식 후 Decode() 즉시 종료
    Caller->>Body: Close()
    Body->>ReadLoop: earlyCloseFn() -> waitForBodyRead <- false
    ReadLoop->>ReadLoop: alive = false -> TCP 소켓 종료
```

### 실험 1: `bodyEOFSignal`과 513바이트 `json.Decoder` 경계 실측

Go 1.24.6(`darwin/arm64`) 로컬 `httptest.NewServer`를 대상으로 `httptrace.ClientTrace.GotConn`의 `info.Reused`를 집계했다. 각 조건마다 직렬 요청 200회를 수행한 결과는 다음과 같다.

```
Go version: go1.24.6 (darwin/arm64, CPUs=12)

[Exp1] 204 No Content (Close only)            | req= 200 | newConn=   1 | reused= 199 ( 99.5%) | total=  24.52ms | p95= 0.148ms
[Exp1] 4KB body (Close only)                  | req= 200 | newConn= 200 | reused=   0 (  0.0%) | total=  35.16ms | p95= 0.315ms
[Exp1] 4KB body (Drain + Close)               | req= 200 | newConn=   1 | reused= 199 ( 99.5%) | total=   8.67ms | p95= 0.058ms
[Exp1] JSON 27B (Decoder.Decode only)         | req= 200 | newConn=   1 | reused= 199 ( 99.5%) | total=   8.16ms | p95= 0.051ms
[Exp1] JSON 513B (Decoder.Decode only)        | req= 200 | newConn= 200 | reused=   0 (  0.0%) | total=  22.76ms | p95= 0.133ms
[Exp1] JSON 513B (Decode + Drain + Close)     | req= 200 | newConn=   1 | reused= 199 ( 99.5%) | total=   8.64ms | p95= 0.059ms
```

| 시나리오 (200회 직렬 요청) | 신규 TCP 연결 | 재사용 연결 | 재사용률 | 전체 소요 | p95 지연 |
|---|---:|---:|---:|---:|---:|
| `204 No Content` (`Close`만) | 1 | 199 | 99.5% | 24.52 ms | 0.148 ms |
| 4 KB 본문 (`Close`만) | 200 | 0 | 0.0% | 35.16 ms | 0.315 ms |
| 4 KB 본문 (`Drain + Close`) | 1 | 199 | 99.5% | 8.67 ms | 0.058 ms |
| JSON 27 B (`Decoder.Decode`만) | 1 | 199 | 99.5% | 8.16 ms | 0.051 ms |
| JSON 513 B (`Decoder.Decode`만) | 200 | 0 | 0.0% | 22.76 ms | 0.133 ms |
| JSON 513 B (`Decode + Drain + Close`) | 1 | 199 | 99.5% | 8.64 ms | 0.059 ms |

실측 결과가 소스코드 분석과 정확히 일치한다. 27바이트 JSON에서는 `Decode()`만으로 99.5%가 재사용되어 문제가 숨어 있다가, 513바이트(512B JSON + `\n`)에서는 단 1바이트를 읽지 않은 탓에 재사용률이 0.0%(신규 연결 200건)로 떨어졌다. `Decode()` 뒤에 잔여 바이트를 비우고 닫으면 다시 99.5%(신규 연결 1건)로 회복되며, 로컬 루프백에서도 전체 소요 시간이 22.76 ms에서 8.64 ms로 줄어든다.

---

## `DefaultTransport`의 `MaxIdleConnsPerHost = 2` 함정

본문을 완벽히 비우고 닫아도 동시 트래픽이 몰리면 커넥션 재사용이 또 다른 지점에서 깨진다. `src/net/http/transport.go`의 `DefaultTransport`와 `maxIdleConnsPerHost()` 정의를 보면 원인이 바로 드러난다.

```go
// src/net/http/transport.go (Go 1.24.6)
var DefaultTransport RoundTripper = &Transport{
    Proxy: ProxyFromEnvironment,
    DialContext: defaultTransportDialContext(&net.Dialer{
        Timeout:   30 * time.Second,
        KeepAlive: 30 * time.Second,
    }),
    ForceAttemptHTTP2:     true,
    MaxIdleConns:          100,
    IdleConnTimeout:       90 * time.Second,
    TLSHandshakeTimeout:   10 * time.Second,
    ExpectContinueTimeout: 1 * time.Second,
}

const DefaultMaxIdleConnsPerHost = 2

func (t *Transport) maxIdleConnsPerHost() int {
    if v := t.MaxIdleConnsPerHost; v != 0 {
        return v
    }
    return DefaultMaxIdleConnsPerHost
}
```

`DefaultTransport`는 전체 호스트 합산 유휴 상한(`MaxIdleConns`)을 `100`으로 두지만, 호스트별 상한인 `MaxIdleConnsPerHost`는 명시하지 않아 `0`이다. `tryPutIdleConn()`은 대기 중인 요청(`t.idleConnWait[key]`)에 즉시 넘겨줄 고루틴이 없을 때 `t.idleConn[key]` 길이를 검사한다.

```go
// src/net/http/transport.go (Go 1.24.6, tryPutIdleConn 내부)
idles := t.idleConn[key]
if len(idles) >= t.maxIdleConnsPerHost() {
    return errTooManyIdleHost
}
```

호스트당 유휴 커넥션이 이미 2개 차 있으면 3번째부터 반환되는 커넥션은 `errTooManyIdleHost`를 반환받고 `putOrCloseIdleConn()`에서 즉시 `pconn.close(err)`로 닫힌다. 마이크로서비스 백엔드처럼 소수의 고정 업스트림(결제 게이트웨이, 내부 API, 검색 엔진 등)으로 높은 동시성 요청을 보내는 구조에서는 `MaxIdleConns: 100` 설정이 사실상 무력화된다.

### 실험 2: 동시 워커 32개 × 20회 버스트(총 640요청) 실측

각 요청당 서버 처리 지연 2 ms를 두고, 32개 고루틴이 동시에 요청을 보내는 웨이브를 20회 반복했다. 모든 요청은 `io.Copy(io.Discard, resp.Body)`와 `resp.Body.Close()`를 정상 수행했다. 웨이브 사이에 5 ms 간격을 두어 커넥션이 유휴 풀로 돌아가는 경우와, 간격 없이 연속 투입하는 경우를 모두 측정했다.

```
[Exp2] Default (MaxIdlePerHost=0 -> 2)        | req= 640 | newConn= 602 | reused=  38 (  5.9%) | total= 182.92ms | p95= 3.416ms
[Exp2] Tuned   (MaxIdlePerHost=16)            | req= 640 | newConn= 332 | reused= 308 ( 48.1%) | total= 212.46ms | p95= 4.779ms
[Exp2] Tuned   (MaxIdlePerHost=32)            | req= 640 | newConn=  32 | reused= 608 ( 95.0%) | total= 196.59ms | p95= 4.697ms
[Exp2] Default (no pause, 0 -> 2)             | req= 640 | newConn= 579 | reused=  61 (  9.5%) | total= 115.48ms | p95= 7.417ms
[Exp2] Tuned   (no pause, 32)                 | req= 640 | newConn=  32 | reused= 608 ( 95.0%) | total=  80.61ms | p95= 4.662ms
```

| 설정 (동시 32 × 20웨이브 = 640요청) | 웨이브 간격 | 신규 TCP 연결 | 재사용 연결 | 재사용률 | 전체 소요 | p95 지연 |
|---|---:|---:|---:|---:|---:|---:|
| 기본값 (`MaxIdleConnsPerHost=0 → 2`) | 5 ms | 602 | 38 | 5.9% | 182.92 ms | 3.416 ms |
| 튜닝 (`MaxIdleConnsPerHost=16`) | 5 ms | 332 | 308 | 48.1% | 212.46 ms | 4.779 ms |
| 튜닝 (`MaxIdleConnsPerHost=32`) | 5 ms | 32 | 608 | 95.0% | 196.59 ms | 4.697 ms |
| 기본값 (`MaxIdleConnsPerHost=0 → 2`) | 0 ms | 579 | 61 | 9.5% | 115.48 ms | 7.417 ms |
| 튜닝 (`MaxIdleConnsPerHost=32`) | 0 ms | 32 | 608 | 95.0% | 80.61 ms | 4.662 ms |

5 ms 간격 조건의 숫자가 이론값과 1건의 오차도 없이 떨어졌다. 첫 웨이브에서 32개 연결을 열고 종료 시 2개만 남기므로, 이후 19개 웨이브마다 2개만 재사용되고 30개씩 새로 연결된다(`32 + 19 × 30 = 602` 신규, `19 × 2 = 38` 재사용). `MaxIdleConnsPerHost`를 워커 수와 같은 `32`로 맞추면 640회 요청 동안 신규 TCP 연결이 정확히 `32`건으로 고정된다.

간격이 `0 ms`인 조건에서도 기본값은 579건의 신규 연결을 만들며 p95 지연이 7.417 ms까지 올라갔지만, `MaxIdleConnsPerHost=32`에서는 신규 연결 32건, p95 4.662 ms, 전체 소요 80.61 ms로 내려갔다. (`0 ms` 기본값에서 재사용이 38건이 아니라 61건으로 조금 늘어난 이유는, `tryPutIdleConn()`의 `idleConnWait` 직접 전달 경로가 다음 웨이브의 대기 고루틴 일부에게 유휴 풀을 거치지 않고 소켓을 바로 넘겼기 때문이다.)

---

## 무조건적인 `io.Copy(io.Discard, resp.Body)`의 함정과 상한 드레인

"커넥션을 재사용하려면 닫기 전에 무조건 `io.Copy(io.Discard, resp.Body)`를 호출하라"는 조언을 그대로 적용하면 반대의 문제가 생긴다. 업스트림이 `502 Bad Gateway` HTML 에러 페이지나 예상치 못한 대형 스트림(예: 수 MB 이상)을 내려줄 때, 호출자가 본문을 버리려는데도 커넥션 하나를 살리자고 수 MB를 끝까지 네트워크로 읽어 들이는 낭비가 발생한다.

이 트레이드오프는 `io.CopyN(io.Discard, resp.Body, maxDrainBytes)`처럼 드레인 상한을 두어 해결하는 편이 안전하다.

```go
const maxDrainBytes = 64 * 1024 // 64 KiB

func drainAndClose(body io.ReadCloser) {
    if body == nil {
        return
    }
    _, _ = io.CopyN(io.Discard, body, maxDrainBytes)
    _ = body.Close()
}
```

### 실험 3: 4 KB 정상 응답 vs 2 MB 에러 응답에서 무제한 드레인 대 64 KiB 상한 드레인

```
[Exp3] 4KB + Unbounded io.Copy                | req= 100 | newConn=   1 | reused=  99 ( 99.0%) | drained=  400.0KB | total=  13.31ms
[Exp3] 4KB + Bounded CopyN(64KB)              | req= 100 | newConn=   1 | reused=  99 ( 99.0%) | drained=  400.0KB | total=  15.76ms
[Exp3] 2MB err + Unbounded io.Copy            | req=  30 | newConn=   1 | reused=  29 ( 96.7%) | drained=61440.0KB | total=  31.40ms
[Exp3] 2MB err + Bounded CopyN(64KB)          | req=  30 | newConn=  30 | reused=   0 (  0.0%) | drained= 1920.0KB | total=   5.97ms
```

| 시나리오 | 요청 수 | 신규 연결 | 재사용률 | 드레인 전송량 | 전체 소요 |
|---|---:|---:|---:|---:|---:|
| 4 KB 응답 + 무제한 `io.Copy` | 100 | 1 | 99.0% | 400.0 KB | 13.31 ms |
| 4 KB 응답 + `io.CopyN(64 KiB)` | 100 | 1 | 99.0% | 400.0 KB | 15.76 ms |
| 2 MB 에러 + 무제한 `io.Copy` | 30 | 1 | 96.7% | 61,440.0 KB | 31.40 ms |
| 2 MB 에러 + `io.CopyN(64 KiB)` | 30 | 30 | 0.0% | 1,920.0 KB | 5.97 ms |

4 KB 응답에서는 `io.CopyN(64 KiB)`가 무제한 드레인과 동일하게 99.0% 재사용을 유지한다. 반면 2 MB 에러 응답을 30회 버리는 상황에서는 무제한 `io.Copy`가 60 MiB를 모두 읽느라 31.40 ms를 쓴 반면, 64 KiB 상한 드레인은 1.875 MiB만 읽고 소켓을 정리해 5.97 ms로 끝났다. 일반적인 JSON API 에러나 `json.Decoder` 뒤의 잔여 1바이트(`\n`)는 64 KiB 안에 여유 있게 들어가므로 재사용을 지키면서 대형 본문 위험만 잘라낼 수 있다.

---

## 실무 적용 체크리스트

Go HTTP 클라이언트 커넥션 재사용을 안정적으로 유지하려면 다음 기준을 함께 점검하는 편이 좋다.

1. **`DefaultTransport`를 그대로 쓰지 말고 `Clone()` 후 호스트당 상한 조정**: `http.DefaultTransport.(*http.Transport).Clone()`으로 기본 타임아웃과 프록시 설정을 유지한 채, 대상 업스트림의 동시 요청 수에 맞춰 `MaxIdleConnsPerHost`와 `MaxIdleConns`를 설정한다.
2. **예외·조기 반환·`json.Decoder` 경로 모두 `drainAndClose` 사용**: `defer drainAndClose(resp.Body)` 형태로 감싸 두면 `4xx`/`5xx` 조기 반환이나 `json.Decoder`의 512바이트 경계 잔여 바이트에서도 `io.EOF`까지 안전하게 비우고 반환된다.
3. **HTTP/2 여부 구분**: 이 글에서 다룬 `bodyEOFSignal`과 `MaxIdleConnsPerHost` 풀링 제약은 HTTP/1.1 기준이다. 업스트림이 HTTPS + HTTP/2 멀티플렉싱을 지원하면 하나의 TCP 커넥션이 여러 스트림을 동시에 처리하므로 `MaxIdleConnsPerHost = 2`의 영향은 크게 줄어든다. 다만 평문 내부 HTTP/1.1 호출이나 HTTP/1.1 프록시 경유 구간에서는 위 조건이 그대로 적용된다.
4. **테스트에서 `httptrace`로 재사용률 고정**: 단위·통합 테스트에 `httptrace.ClientTrace{GotConn: ...}` 훅을 붙여 기대 재사용률(예: 신규 연결 수 상한)을 단언해 두면, 추후 에러 처리 분기 추가 시 재사용이 조용히 깨지는 회귀를 바로 잡을 수 있다.

---

## 측정 환경과 해석의 한계

- 이 글의 모든 실측 수치는 Go 1.24.6(`darwin/arm64`, 12 CPU) 환경의 로컬 루프백(`httptest.NewServer`, 평문 HTTP/1.1)에서 측정한 값이다.
- 실제 운영 환경의 TLS 핸드셰이크, 원격 네트워크 RTT, NAT/방화벽의 유휴 타임아웃, 업스트림 서버의 `Keep-Alive` 최대 요청 수(`MaxKeepAliveRequests`)에 따른 지연 차이는 본 실험에 포함되지 않았으며, TLS와 원격 RTT가 더해질수록 신규 연결 생성 비용은 루프백 실측치보다 더 크게 벌어질 가능성이 높다.
- 실험 2의 5 ms 간격 버스트는 동시 요청이 끝난 뒤 유휴 풀을 거치는 패턴을 명확히 드러내기 위한 합성 시나리오다. 연속 포화 트래픽에서는 `tryPutIdleConn()`의 대기자 직접 전달(`idleConnWait`) 비율에 따라 기본값에서도 재사용률이 달라질 수 있다.

---

## 참고 자료

- Go 1.24.6 `net/http/transport.go` 소스코드: [github.com/golang/go/blob/go1.24.6/src/net/http/transport.go](https://github.com/golang/go/blob/go1.24.6/src/net/http/transport.go)
- Go 1.24.6 `encoding/json/stream.go` 소스코드: [github.com/golang/go/blob/go1.24.6/src/encoding/json/stream.go](https://github.com/golang/go/blob/go1.24.6/src/encoding/json/stream.go)
- Go 표준 라이브러리 `net/http` 문서: [pkg.go.dev/net/http](https://pkg.go.dev/net/http)
- Go 표준 라이브러리 `net/http/httptrace` 문서: [pkg.go.dev/net/http/httptrace](https://pkg.go.dev/net/http/httptrace)
- HTTP/1.1 Persistent Connections 명세: [RFC 9112 (IETF Datatracker)](https://datatracker.ietf.org/doc/html/rfc9112)
