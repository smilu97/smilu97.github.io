---
title: "Tomcat 메서드 제외 설정을 추가했는데 공통 제외 목록이 풀린 이유"
description: "Pinpoint의 profiler.server.trace.excludemethod와 profiler.tomcat.trace.excludemethod는 합집합으로 병합되지 않고 개별 설정이 공통 설정을 대체한다. PR #10639 코드를 따라 동작 원리와 운영 설정 기준을 정리한다."
topic: "Pinpoint APM · Agent"
date: 2026-12-21T21:00:00+09:00
category: "기술"
work: naver
---

Pinpoint Agent에서 불필요한 HTTP 메서드 추적을 끄기 위해 공통 설정에 `OPTIONS`를 넣어 둔 상태에서, Tomcat에 `HEAD`까지 추가로 제외하려고 다음과 같이 한 줄을 덧붙이는 경우가 있다.

```properties
profiler.server.trace.excludemethod=OPTIONS
profiler.tomcat.trace.excludemethod=HEAD
```

겉으로 보면 공통 목록(`OPTIONS`)에 Tomcat 전용 항목(`HEAD`)이 합쳐져 두 메서드 모두 추적에서 빠질 것처럼 읽힌다. 그러나 실제 Pinpoint 코드에서는 `HEAD`만 제외되고, 기존에 제외되던 `OPTIONS` 요청은 다시 추적 대상이 된다.

이 동작은 버그가 아니라 Pinpoint `ServerConfig`의 일관된 우선순위 규칙에서 비롯된다. 이 글은 HTTP 메서드 단위 전체 추적 제외 기능이 도입된 [이슈 #10637](https://github.com/pinpoint-apm/pinpoint/issues/10637)과 [PR #10639](https://github.com/pinpoint-apm/pinpoint/pull/10639)(병합 커밋 [`ce264f6c43`](https://github.com/pinpoint-apm/pinpoint/commit/ce264f6c43bb7eb293ec5887c9ee7c74dd6c18a1))을 기준으로, 왜 개별 설정이 공통 목록을 병합하지 않고 대체하는지 코드 경로를 따라 확인하고 Tomcat 단독 적용과 다중 서버 플러그인 공용 설정의 기준을 정리한다.

---

## `excludemethod`와 `trace.excludemethod`의 차이

먼저 이름이 비슷한 두 설정의 역할부터 구분할 필요가 있다. 이슈 #10637이 제기된 배경 자체가 기존 설정의 혼동이었다.

- **`profiler.server.excludemethod` / `profiler.tomcat.excludemethod`**: 트레이스 자체는 그대로 생성하되, 지정된 HTTP 메서드에 대해 요청 파라미터 기록만 건너뛴다(`ParameterRecorderFactory`에 전달).
- **`profiler.server.trace.excludemethod` / `profiler.tomcat.trace.excludemethod`**: PR #10639에서 새로 추가된 설정이다. 지정된 HTTP 메서드가 들어오면 트레이스 생성 단계에서 즉시 중단해 스팬 전체를 기록하지 않는다.

요청이 들어왔을 때 [`ServletRequestListener.java`](https://github.com/pinpoint-apm/pinpoint/blob/ce264f6c43bb7eb293ec5887c9ee7c74dd6c18a1/bootstraps/bootstrap-core/src/main/java/com/navercorp/pinpoint/bootstrap/plugin/request/ServletRequestListener.java)의 `createTrace()`는 URL 제외 필터를 확인한 직후 메서드 제외 필터를 평가한다.

```java
// bootstraps/bootstrap-core/.../plugin/request/ServletRequestListener.java (ce264f6c43)
private Trace createTrace(REQ request) {
    final String requestURI = requestAdaptor.getRpcName(request);
    if (this.excludeUrlFilter.filter(requestURI)) {
        if (isTrace) {
            logger.trace("Filter requestURI={}", requestURI);
        }
        return null;
    }

    final String methodName = requestAdaptor.getMethodName(request);
    if (this.excludeMethodFilter.filter(methodName)) {
        if (isTrace) {
            logger.trace("Filter methodName={}", methodName);
        }
        return null;
    }

    final Trace trace = this.requestTraceReader.read(request);
    // ...
}
```

`excludeMethodFilter.filter(methodName)`가 `true`를 반환하면 `requestTraceReader.read(request)`로 넘어가기 전에 `null`을 돌려주므로, 해당 요청에 대한 루트 스팬과 하위 스팬 이벤트가 모두 생성되지 않는다.

---

## 개별 설정이 공통 설정을 대체하는 코드 경로

Tomcat 플러그인은 [`TomcatConfig.java`](https://github.com/pinpoint-apm/pinpoint/blob/ce264f6c43bb7eb293ec5887c9ee7c74dd6c18a1/plugins/tomcat/src/main/java/com/navercorp/pinpoint/plugin/tomcat/TomcatConfig.java)에서 `ServerConfig`를 통해 필터를 초기화한다.

```java
// plugins/tomcat/.../plugin/tomcat/TomcatConfig.java (ce264f6c43)
final ServerConfig serverConfig = new ServerConfig(config);
this.excludeUrlFilter = serverConfig.getExcludeUrlFilter("profiler.tomcat.excludeurl");
this.traceExcludeMethodFilter = serverConfig.getTraceExcludeMethodFilter("profiler.tomcat.trace.excludemethod");
this.excludeProfileMethodFilter = serverConfig.getExcludeMethodFilter("profiler.tomcat.excludemethod");
```

여기서 호출되는 [`ServerConfig.java`](https://github.com/pinpoint-apm/pinpoint/blob/ce264f6c43bb7eb293ec5887c9ee7c74dd6c18a1/bootstraps/bootstrap-core/src/main/java/com/navercorp/pinpoint/bootstrap/config/ServerConfig.java)의 핵심 구현은 다음과 같다.

```java
// bootstraps/bootstrap-core/.../bootstrap/config/ServerConfig.java (ce264f6c43)
static final String EXCLUDE_METHOD_PROPERTY_NAME = "profiler.server.excludemethod";
static final String PRE_EXCLUDE_METHOD_PROPERTY_NAME = "profiler.server.trace.excludemethod";

public Filter<String> getTraceExcludeMethodFilter(final String propertyName) {
    return getStringFilter(propertyName, PRE_EXCLUDE_METHOD_PROPERTY_NAME);
}

private Filter<String> getStringFilter(String propertyName, String fallbackPropertyName) {
    Objects.requireNonNull(propertyName, "propertyName");

    final String propertyValue = config.readString(propertyName, "");
    if (!propertyValue.isEmpty()) {
        // Individual settings take precedence.
        return new ExcludeMethodFilter(propertyValue);
    }
    final String serverExcludeUrlPropertyValue = config.readString(fallbackPropertyName, "");
    if (!serverExcludeUrlPropertyValue.isEmpty()) {
        return new ExcludeMethodFilter(serverExcludeUrlPropertyValue);
    }

    return new SkipFilter<>();
}
```

분기는 단순하다. 개별 키(`profiler.tomcat.trace.excludemethod`)의 문자열이 비어 있지 않으면 곧바로 그 값만으로 `ExcludeMethodFilter`를 만들어 반환한다. 공통 키(`profiler.server.trace.excludemethod`)는 개별 키가 비어 있을 때만 읽히는 폴백(fallback)이다. 두 문자열을 이어 붙이거나 `Set`을 합치는 병합 로직은 없다.

이 분기 흐름을 도식으로 정리하면 다음과 같다.

> 도식 설명: `ServerConfig.getStringFilter()`가 개별 키(`profiler.tomcat.trace.excludemethod`)의 비어 있음 여부를 먼저 확인해 값이 있으면 공통 키(`profiler.server.trace.excludemethod`)를 참조하지 않고 `ExcludeMethodFilter`로 대체하고, 비어 있을 때만 공통 폴백과 `SkipFilter`로 분기하는 흐름이다.

```mermaid
flowchart TD
    A["TomcatConfig 초기화 (getTraceExcludeMethodFilter)"] --> B{"개별 키 확인: profiler.tomcat.trace.excludemethod"}
    B -->|"비어 있지 않음 (예: HEAD 또는 OPTIONS,HEAD)"| C["ExcludeMethodFilter(개별 값) 반환 — 공통 키 미참조, 대체"]
    B -->|"비어 있음 (미설정 또는 빈 값)"| D{"공통 키 확인: profiler.server.trace.excludemethod"}
    D -->|"비어 있지 않음 (예: OPTIONS)"| E["ExcludeMethodFilter(공통 값) 반환"]
    D -->|"비어 있음"| F["SkipFilter 반환 (모든 메서드 통과)"]
```

실제로 [`pinpoint-root.config`](https://github.com/pinpoint-apm/pinpoint/blob/ce264f6c43bb7eb293ec5887c9ee7c74dd6c18a1/agent/src/main/resources/pinpoint-root.config) 상단 주석에도 이 원칙이 명시되어 있다.

```properties
# Individual settings take precedence.
# For example, setting "profiler.tomcat.excludeurl=A" takes precedence over setting "profiler.server.excludeurl=B".
```

URL 제외(`excludeurl`), 파라미터 제외(`excludemethod`), 트레이스 메서드 제외(`trace.excludemethod`), Real IP 헤더(`realipheader`)까지 `ServerConfig`가 관리하는 서버 공통 옵션은 모두 같은 규칙을 따른다.

문자열 파싱 자체는 [`ExcludeMethodFilter.java`](https://github.com/pinpoint-apm/pinpoint/blob/ce264f6c43bb7eb293ec5887c9ee7c74dd6c18a1/bootstraps/bootstrap-core/src/main/java/com/navercorp/pinpoint/bootstrap/config/ExcludeMethodFilter.java)가 담당한다. 쉼표(`,`)로 토큰을 나누고 각 토큰의 앞뒤 공백을 제거한 뒤 대문자(`toUpperCase()`)로 정규화해 `HashSet`에 담는다. 따라서 `OPTIONS,HEAD`나 `options, head` 모두 내부적으로 `{"OPTIONS", "HEAD"}` 집합으로 변환된다.

---

## 커밋 `ce264f6c43` 코드 직접 실행으로 확인한 동작

동작을 추측에 맡기지 않고, 커밋 `ce264f6c43bb7eb293ec5887c9ee7c74dd6c18a1`의 실제 클래스(`DefaultProfilerConfig`, `ServerConfig`, `TomcatConfig`, `JettyConfiguration`, `ExcludeMethodFilter`, `SkipFilter`)를 JDK 21 환경에서 컴파일해 `Properties` 입력 조합별로 필터 반환값(`true` = 추적 제외, `false` = 추적 통과)을 직접 실행해 검증했다.

| 시나리오 | 설정 조합 | Tomcat 결과 (`OPTIONS` / `HEAD` / `GET`) | Jetty 결과 (`OPTIONS` / `HEAD` / `GET`) | 해석 |
| --- | --- | --- | --- | --- |
| 1. 공통만 지정 | `profiler.server.trace.excludemethod=OPTIONS` | 제외 / 통과 / 통과 | 제외 / 통과 / 통과 | 개별 설정이 없어 두 플러그인 모두 공통 폴백 사용 |
| 2. 공통 + Tomcat `HEAD` 추가 | `profiler.server.trace.excludemethod=OPTIONS`<br>`profiler.tomcat.trace.excludemethod=HEAD` | **통과** / 제외 / 통과 | 제외 / 통과 / 통과 | Tomcat은 개별 설정으로 대체되어 `OPTIONS`가 다시 통과 |
| 3. Tomcat 한 줄만 지정 | `profiler.tomcat.trace.excludemethod=OPTIONS,HEAD` | 제외 / 제외 / 통과 | 통과 / 통과 / 통과 (`SkipFilter`) | Tomcat은 한 줄로 두 메서드 모두 제외, 다른 플러그인은 미적용 |
| 4. 공통 + Tomcat 전체 목록 | `profiler.server.trace.excludemethod=OPTIONS`<br>`profiler.tomcat.trace.excludemethod=OPTIONS,HEAD` | 제외 / 제외 / 통과 | 제외 / 통과 / 통과 | Tomcat은 둘 다 제외, Jetty 등 다른 플러그인은 `OPTIONS` 유지 |
| 5. 공통 + Tomcat 빈 값 | `profiler.server.trace.excludemethod=OPTIONS`<br>`profiler.tomcat.trace.excludemethod=` | 제외 / 통과 / 통과 | 제외 / 통과 / 통과 | 빈 문자열(`""`)은 미설정과 동일하게 취급되어 공통 폴백 사용 |

위 결과는 실제 Tomcat 서버를 띄워 HTTP 트래픽을 보낸 엔드투엔드 계측 결과가 아니라, 해당 커밋의 설정 파서와 필터 객체(`TomcatConfig.getTraceExcludeMethodFilter()`, `JettyConfiguration.getTraceExcludeMethodFilter()`)를 단위 실행해 확인한 실측값이다. 다만 `ServletRequestListener.createTrace()`가 `this.excludeMethodFilter.filter(methodName)`의 반환값으로 트레이스 생성 여부를 곧바로 분기하므로, 필터 판정 결과가 곧 요청 추적 여부로 이어진다.

---

## 운영 설정 기준: Tomcat 단독 vs 다른 서버 플러그인 포함

이 우선순위 규칙을 이해하면 설정 파일에 무엇을 적어야 하는지가 두 경우로 명확히 갈린다.

### 1. Tomcat만 적용하면 되는 경우

Tomcat 애플리케이션에만 `OPTIONS`와 `HEAD` 두 메서드를 제외하려는 목적이라면 아래 **한 줄만 있으면 충분하다**.

```properties
profiler.tomcat.trace.excludemethod=OPTIONS,HEAD
```

이 경우 `profiler.server.trace.excludemethod=OPTIONS`는 Tomcat 동작에 아무 영향을 주지 않는다. 오히려 두 줄을 함께 적어 두면 나중에 설정을 읽는 사람이 "공통 설정과 개별 설정이 합쳐진다"고 오해하거나, 공통 설정만 수정해 Tomcat에도 반영될 것이라 기대하는 실수를 유발한다.

### 2. 공통 설정을 따르는 다른 서버 플러그인도 함께 유지해야 하는 경우

PR #10639 기준으로 `ServerConfig.getTraceExcludeMethodFilter()`를 호출하는 서버 플러그인은 Tomcat 외에도 Jetty, JBoss, Resin, WebLogic, WebSphere, Vert.x HTTP Server, Undertow, Reactor Netty, Akka HTTP까지 총 10종이다.

하나의 공용 `pinpoint.config`를 여러 종류의 서버 애플리케이션이 공유하고 있고, 다른 서버 플러그인에서는 `OPTIONS` 제외를 유지하면서 Tomcat에서만 `HEAD`를 추가로 제외해야 한다면 그때 비로소 두 줄이 모두 필요하다.

```properties
# Tomcat 외 다른 HTTP 서버 플러그인의 기본 제외 목록
profiler.server.trace.excludemethod=OPTIONS
# Tomcat은 공통 목록을 대체하므로 OPTIONS를 포함해 전체 목록을 명시
profiler.tomcat.trace.excludemethod=OPTIONS,HEAD
```

핵심은 공통 키를 "Tomcat의 기반 목록"으로 취급하지 않는 것이다. 개별 플러그인 키를 켜는 순간 해당 플러그인의 제외 목록은 그 한 줄이 전부다.

---

## 정리

- Pinpoint의 HTTP 메서드 전체 추적 제외 필터(`trace.excludemethod`, PR #10639)는 `ServerConfig.getStringFilter()`에서 개별 플러그인 키를 우선 확인하고, 값이 비어 있지 않으면 공통 키(`profiler.server.trace.excludemethod`)를 읽지 않는다.
- 따라서 `profiler.server.trace.excludemethod=OPTIONS` 아래에 `profiler.tomcat.trace.excludemethod=HEAD`만 추가하면 병합이 아니라 대체가 일어나 `OPTIONS`가 다시 추적된다.
- **Tomcat 단독 설정**에서는 `profiler.tomcat.trace.excludemethod=OPTIONS,HEAD` 한 줄로 충분하며 공통 설정은 필요 없다.
- **다른 서버 플러그인과 설정을 공유**해 그쪽에서도 `OPTIONS` 제외를 유지해야 할 때만 공통 설정(`profiler.server.trace.excludemethod=OPTIONS`)을 두고, Tomcat 키에는 `OPTIONS,HEAD` 전체 목록을 함께 명시한다.
