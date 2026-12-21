---
title: "두 개의 여행상품이 마지막 객실 하나를 공유한다면"
description: "서로 다른 여행상품이 같은 객실 풀을 공유할 때 독립 계산이 깨지는 이유와, 연결 컴포넌트 분해 및 운영자 수동 고정 배정을 함께 다룬 도메인 설계를 정리한다."
topic: "Go · 도메인 알고리즘"
date: 2026-12-19T18:50:00+09:00
category: "기술"
work: bluefrog
order: 3
---

오프라인 숙박·체험 예약 시스템에서 서로 다른 두 여행상품이 동일한 객실 재고 풀을 공유하는 경우가 있다. 예를 들어 같은 토요일 날짜에 열리는 주말 서핑 입문 캠프와 가족 갯벌 체험 1박 상품이 모두 같은 숙소의 `4인 온돌방` 1실을 후보 객실로 등록해 둔 상태다. 각 상품 화면에는 잔여 1실이 정상적으로 표시되지만, 실제 물리 객실은 1실뿐이므로 양쪽 상품에 4인 일행이 한 팀씩 예약하면 상품 단위의 독립 배정이 성립하지 않는다.

이 글은 여러 여행상품이 객실 풀을 공유할 때 독립 계산과 순차 계산이 실패하는 이유, 이분 그래프 연결 컴포넌트 분해를 통한 부분 문제 분리, 사전 확정 주문과 운영자 수동 고정(`Pinned`) 처리, 낙관적 동시성 제어, 그리고 설계의 한계를 정리한다. 본문의 숙소, 여행상품, 코드, 시나리오는 실제 오프라인 예약·운영 도메인 문제를 설명하기 위해 재구성한 가상 사례다.

---

## 상품별 독립 계산과 순차 계산의 한계

예약 운영 도구를 처음 만들 때는 보통 상품 단위로 주문을 모으고 해당 상품의 후보 객실 재고를 불러와 일행별 방을 배정한다. 상품이 물리 객실을 독점하는 동안은 이 구조로 충분하지만, 여러 상품이 같은 객실을 공유하면 두 가지 문제가 발생한다.

첫째는 이중 배정이다. 서핑 캠프 계산기와 갯벌 체험 계산기가 각자 독립적으로 마지막 4인 온돌방을 배정하면, 양쪽 모두 배정 완료로 표시되지만 현장 체크인 시 두 팀이 같은 방에 겹친다.

둘째는 순차 계산에 따른 해 누락이다. 이중 배정을 막기 위해 상품 A를 먼저 계산해 재고를 차감한 뒤 상품 B를 계산하면 가능한 해를 놓칠 수 있다. 4인 온돌방 1실과 6인 복층방 1실이 남아 있는 경우를 예로 들자.

- **일행 1** (서핑 캠프, 4명): 4인 온돌방 또는 6인 복층방 배정 가능
- **일행 2** (갯벌 체험, 4명): 4인 온돌방만 배정 가능

서핑 캠프를 먼저 계산하면 빈 침대가 없는 4인 온돌방을 일행 1에 배정한다. 이어서 갯벌 체험을 계산할 때는 6인 복층방만 남아 일행 2가 배정 불가 처리된다. 두 일행을 함께 고려하면 일행 1을 6인 복층방에, 일행 2를 4인 온돌방에 배정해 전원 수용할 수 있다.

여기에 동일 예약자가 같은 날짜에 두 상품을 함께 주문하는 경우도 처리해야 한다. 한 주문번호에 서핑 캠프 2명과 갯벌 체험 2명이 묶여 있다면 현장에서는 두 팀이 아니라 4명짜리 한 일행이다. 인원은 합산하고, 허용 객실 후보는 두 상품의 공통 후보 교집합으로 좁혀야 한다. 만약 어느 한쪽 주문 행에 옵션 누락 같은 확인 사항(`Issue`)이 있으면 병합된 일행 전체를 자동 배정에서 제외해 운영자가 직접 확인하도록 해야 한다.

---

## 공유 객실 기준 이분 그래프와 연결 컴포넌트 분해

상품 경계를 없애고 날짜·숙소 전체 팀과 객실 재고를 한 번에 계산하면 이중 배정과 순차 계산의 해 누락을 모두 피할 수 있다. 다만 객실 배정은 제약이 붙은 조합 최적화 문제여서 팀과 객실 조합이 늘어나면 탐색 공간이 지수적으로 커진다. 한 달치 30일과 여러 숙소를 하나의 탐색 트리에 넣으면 서로 무관한 날짜의 조합이 곱셈으로 얽혀 타임아웃이 발생하기 쉽다.

이때 다음 성질을 이용해 문제를 분해할 수 있다.

> 후보 객실을 단 하나도 공유하지 않는 두 팀은 용량 제약과 비용 제약에서 서로 영향을 주지 않는다.

배정 대상 팀을 왼쪽 정점 집합, 객실 타입(자원)을 오른쪽 정점 집합으로 두고 팀이 특정 객실을 후보로 쓸 수 있으면 간선을 연결하는 이분 그래프(Bipartite Graph)를 구성한다. 상품 구분은 간선 조건에 포함하지 않는다.

![공유 후보 객실을 간선으로 묶어 함께 풀어야 하는 연결 컴포넌트 1과 독립 문제인 연결 컴포넌트 2로 분리한 이분 그래프](/images/diagrams/shared-room-components.webp)

팀 1과 팀 3은 직접 공유하는 객실이 없지만 팀 2가 두 객실을 모두 후보로 가지므로 간접적으로 연결된다. 팀 2의 배정에 따라 팀 1과 팀 3의 가능 여부가 달라지므로 세 팀은 상품이 달라도 하나의 연결 컴포넌트로 묶어 함께 풀어야 한다. 반면 다른 날짜 객실을 쓰는 팀 4는 별도 컴포넌트이므로 독립적으로 계산해도 전역 최적해가 유지된다.

너비 우선 탐색(BFS)으로 연결 컴포넌트를 분리하는 Go 예시는 다음과 같다.

```go
package allocation

type RoomType struct {
	ID          string
	Capacity    int
	MaxQuantity int
}

type Party struct {
	ID             string
	Participants   int
	CandidateCosts map[string]int // roomTypeID -> cost
	Pinned         bool           // 운영자 수동 고정 여부
	Assigned       map[string]int // roomTypeID -> quantity
}

type Problem struct {
	Parties   []Party
	RoomTypes []RoomType
}

// SplitComponents는 후보 객실을 공유하는 팀들을 상품과 무관하게
// 하나의 연결 컴포넌트로 묶어 독립된 부분 문제 목록으로 나눈다.
func SplitComponents(input Problem) []Problem {
	partiesByRoom := make(map[string][]int)
	for i, p := range input.Parties {
		for roomID := range p.CandidateCosts {
			partiesByRoom[roomID] = append(partiesByRoom[roomID], i)
		}
	}

	visited := make([]bool, len(input.Parties))
	var components []Problem

	for seed := range input.Parties {
		if visited[seed] {
			continue
		}
		var comp Problem
		usedRooms := make(map[string]bool)
		queue := []int{seed}
		visited[seed] = true

		for len(queue) > 0 {
			idx := queue[0]
			queue = queue[1:]
			party := input.Parties[idx]
			comp.Parties = append(comp.Parties, party)

			for roomID := range party.CandidateCosts {
				if usedRooms[roomID] {
					continue
				}
				usedRooms[roomID] = true
				for _, neighbor := range partiesByRoom[roomID] {
					if !visited[neighbor] {
						visited[neighbor] = true
						queue = append(queue, neighbor)
					}
				}
			}
		}

		for _, room := range input.RoomTypes {
			if usedRooms[room.ID] {
				comp.RoomTypes = append(comp.RoomTypes, room)
			}
		}
		components = append(components, comp)
	}

	return components
}
```

각 컴포넌트 내부에서는 고정된 팀을 앞쪽으로 정렬한 뒤 분기 한정(branch-and-bound) 백트래킹을 수행한다. 남은 재고 벡터와 현재 팀 인덱스를 키로 삼아 이미 더 좋은 점수로 도달한 상태를 가지치기(dominance memoization)하고, 남은 인원을 모두 배정해도 현재 최적해를 넘지 못하는 분기는 조기에 중단한다.

객실이 부족해 전원 배정이 불가능한 날에도 단순 실패 대신 부분 배정(partial allocation)으로 최대한 많은 인원을 수용해야 한다. 해의 우선순위는 다음 사전식(lexicographic) 기준을 따른다.

1. 배정된 총 인원이 많을수록 우선
2. 같은 인원이면 배정된 팀 수가 많을수록 우선
3. 후보 비용 합계가 낮을수록 우선
4. 남는 빈 침대(유휴 정원)가 적을수록 우선
5. 사용하는 객실 수가 적을수록 우선

전체 컴포넌트 계산에는 공통 `context.WithTimeout`을 적용해, 일정 시간 안에 끝나지 않으면 API가 무한 대기하지 않고 기간이나 상품 범위를 좁히도록 명확히 실패를 반환한다.

---

## 사전 확정 주문과 운영자 수동 고정(`Pinned`) 처리

실제 운영 환경에서는 자동 계산 결과를 그대로 적용하지 않고 운영자가 특정 팀의 방을 수동 지정하거나, 고객이 결제 시점에 이미 특정 객실을 지정해 둔 경우가 많다. 재계산할 때마다 이 결정이 초기화되면 자동 배정 도구를 신뢰하고 쓰기 어렵다. 따라서 자동 계산이 변경해서는 안 되는 배정을 두 층위로 구분해 모델링한다.

### 1. 고객이 객실을 직접 지정한 주문 (사전 확정 수량)

인원 단위로 예약해 운영자가 방을 배정하는 주문과 달리, 고객이 처음부터 특정 객실 타입과 수량을 지정해 결제한 주문은 주문 계약 자체다. 계산기 호출 전에 이 팀을 자동 배정 대상에서 제외하고, 각 객실 타입의 가용 수량(`Available`)에서 사전 확정 수량 합계를 먼저 차감한다. 검증 함수도 이 수량을 기본 사용량으로 포함해 자동 계산이나 수동 조정이 이미 지정된 방을 침범하지 못하게 한다.

### 2. 운영자가 수동으로 고정한 배정 (`Pinned`)

인원 단위 주문은 자동 계산이 초안을 채운 뒤 운영자가 일부 팀의 객실 수량을 수정하고 고정(`Pinned`) 플래그를 켤 수 있다. 다시 자동 계산을 실행할 때는 고정된 팀의 배정만 제약 조건으로 유지하고, 고정하지 않은 기존 추천안은 모두 해제해 재계산한다. 그래야 새로 고정한 팀을 제외한 나머지 팀이 잔여 객실에 맞게 재배치된다.

```go
func Recalculate(ctx context.Context, state BoardState, current map[string]Adjustment) (map[string]Adjustment, error) {
	// 고정된 조정만 새 계산의 제약으로 유지한다.
	pinned := make(map[string]Adjustment)
	for partyID, adj := range current {
		if adj.Pinned {
			pinned[partyID] = adj
		}
	}
	if err := ValidateAdjustments(state, pinned); err != nil {
		return nil, err
	}

	selectedTotals := sumSelectedRooms(state) // 고객이 객실을 직접 지정한 주문 합계
	problem := Problem{}
	for _, r := range state.Rooms {
		remain := max(0, r.Available-selectedTotals[r.ID])
		problem.RoomTypes = append(problem.RoomTypes, RoomType{
			ID: r.ID, Capacity: r.Capacity, MaxQuantity: remain,
		})
	}
	for _, p := range state.Parties {
		// 확인 사항이 있거나 사전 지정 객실 주문은 자동 계산 대상에서 제외한다.
		if p.Issue != "" || len(p.SelectedRooms) > 0 {
			continue
		}
		adj := pinned[p.ID]
		problem.Parties = append(problem.Parties, Party{
			ID:             p.ID,
			Participants:   p.Participants,
			CandidateCosts: p.Candidates,
			Pinned:         adj.Pinned,
			Assigned:       adj.Quantities,
		})
	}

	result := make(map[string]Adjustment)
	for _, comp := range SplitComponents(problem) {
		solved, err := SolvePartial(ctx, comp)
		if err != nil {
			return nil, err
		}
		for _, p := range solved {
			result[p.ID] = Adjustment{
				Quantities: p.Assigned,
				Pinned:     pinned[p.ID].Pinned,
			}
		}
	}
	// 계산 결과 역시 동일한 검증 규칙을 다시 통과해야 한다.
	return result, ValidateAdjustments(state, result)
}
```

수동 조정과 고정 입력은 계산기에 넘기기 전에 다음 규칙으로 검증한다.

- 팀의 후보 목록에 없는 외부 객실 타입 배정은 거부한다.
- 사전 확정 수량을 포함한 전체 배정 합계가 가용 객실 수를 초과하면 거부한다.
- 고정(`Pinned`)을 켠 팀의 배정 객실 정원 합계가 팀 인원보다 작으면 거부한다. 미고정 초안은 임시 저장을 허용하더라도 확정 제약은 최소 정원을 충족해야 한다.
- 확인 사항(`Issue`)이 남아 있거나 사전 지정 객실 주문에 운영 배정을 덮어쓰려 하면 거부한다.

### 초안(Draft) 저장과 낙관적 동시성 제어

통합 배정 보드에 저장하는 배정표는 실제 재고를 잠그는 확정이 아니라 작업 초안(draft)이다. 운영자가 초안을 조정하는 동안 실제 재고를 점유하면 다른 판매 채널의 결제가 막히기 때문이다.

대신 보드의 현재 입력 상태(팀 구성, 인원, 후보, 가용 재고, 기존 확정 점유)를 해시(`inputHash`)로 계산하고, 저장 요청마다 `revision`과 `inputHash`를 함께 검증하는 낙관적 동시성 제어를 적용한다. 다른 운영자가 먼저 저장했거나 그사이 고객이 주문 인원을 변경했다면 `409 Conflict`를 반환하고, 화면은 기존 초안을 최신이 아닌 상태로 표시해 재계산을 유도한다.

이때 주문자 이름 같은 표시 전용 필드는 `inputHash` 계산에서 제외한다. 단순 오타 수정 때문에 운영자가 맞춰 둔 배정 초안 전체가 무효화되는 일을 막기 위해서다. 반대로 원본 조회 결과가 행 수 제한에 걸려 잘렸다면(`Truncated`) 불완전한 수요로 잘못된 배정표를 만들지 않도록 처음부터 에러를 반환한다.

---

## 검증해야 할 주요 경계 사례

배정 도메인 로직에서는 깨지면 안 되는 불변식(invariant)을 테스트로 고정하는 것이 중요하다. 주요 경계 사례와 기대 동작은 다음과 같다.

| 경계 사례 | 기대 동작 |
| :--- | :--- |
| 서로 다른 상품의 두 팀(각 4명)이 마지막 4인실 1실을 공유 | 자동 계산 결과 두 팀의 배정 합계가 정확히 1실이어야 하며, 양쪽에 1실씩 주는 수동 조정은 초과 사용으로 거부 |
| 3개 팀이 객실 A, B를 사슬처럼 공유 (`T1:A`, `T2:A·B`, `T3:B`)하고 4번째 팀이 다른 날짜의 `C`를 사용 | 연결 컴포넌트가 정확히 2개(`{T1, T2, T3}`와 `{T4}`)로 분리 |
| 경합 상황에서 특정 팀에 마지막 객실을 `Pinned`로 고정 후 재계산 | 고정된 팀의 배정과 `Pinned` 플래그가 그대로 유지되고, 나머지 팀은 해당 방을 건드리지 못함 |
| 팀의 후보 목록에 없는 객실 타입 배정 시도 | 검증 단계에서 거부 |
| 고객이 직접 객실을 지정한 주문과 일반 인원 주문이 같은 객실 풀에 존재 | 지정 주문의 수량이 한 번만 차감되어 보호되고, 일반 팀에 중복 배정되지 않음 |
| 같은 주문번호·같은 날짜가 두 상품에 걸쳐 들어옴 | 한 일행으로 병합(인원 합산, 후보 교집합), 한쪽에만 있는 `issue`도 병합된 팀 전체에 전파, 표시용 이름 변경은 `inputHash`를 깨지 않음 |
| 원본 데이터가 잘려(`Truncated`) 들어온 경우 | 부분 수요 계산을 거부 |
| 저장 직전 다른 사용자가 개정(`revision`)을 올리거나 주문 인원이 변경됨 | `409 Conflict` 반환, 재조회 시 낡은 초안이 현재 유효안으로 노출되지 않음 |

---

## 설계의 한계와 트레이드오프

그래프 분해와 고정 제약 조합에도 명확한 한계가 있다.

1. **성수기 그래프 결합**: 연결 컴포넌트 분해는 그래프가 듬성할 때 효과적이다. 연휴 주말에 열리는 10개 상품이 모두 공통 예비 4인실 하나를 후보에 걸어 두면 모든 팀이 하나의 컴포넌트로 합쳐져 분해 이점이 사라지고, 분기 한정 탐색이 타임아웃에 도달할 수 있다. 이 경우 기간이나 상품 범위를 줄여 재실행해야 하며, 더 큰 규모를 풀어야 한다면 정수 선형 계획법(ILP) 솔버나 휴리스틱 근사로 전환해야 한다.
2. **수학적 최적해와 현장 선호의 차이**: 부분 배정은 `배정 인원 → 팀 수 → 비용 → 유휴 정원 → 객실 수` 순으로 점수를 매긴다. 5명 1팀을 넣기 위해 2명 2팀이 제외되는 결과나, 같은 단체를 같은 층에 모으고 싶은 암묵적 선호는 숫자 목적함수만으로 반영하기 어렵다. 운영자 수동 고정과 조정이 핵심 기능으로 남아야 하는 이유다.
3. **초안과 실제 점유 사이의 시간차**: 초안이 재고를 실시간 잠그지 않으므로 주문이 집중되는 피크 시간대에는 저장 시점에 `inputHash`가 바뀌어 충돌이 잦아질 수 있다. 낙관적 잠금은 데이터 오염을 막지만 충돌 자체를 없애지는 못한다.
4. **상품 간 후보 불일치**: 동일 예약자가 두 상품을 함께 주문했는데 두 상품의 객실 후보 교집합이 비어 있으면 자동 계산이 임의로 추측하지 않고 확인 필요 상태로 제외한다. 안전한 처리이지만 상품별 후보 설정의 일관성을 운영자가 지속적으로 관리해야 한다.

---

## 정리

공유 객실 풀 위에서의 배정 문제는 개별 상품 단위가 아니라 자원 공유 그래프 단위로 범위를 다시 잡아야 풀린다.

- 상품 경계 대신 공유 후보 객실을 간선으로 삼아 이분 그래프의 연결 컴포넌트를 분리하면 전역 최적성을 유지하면서 탐색 범위를 줄일 수 있다.
- 고객의 사전 지정 수량은 계산 전에 가용 재고에서 먼저 차감하고, 운영자의 수동 고정(`Pinned`)만 재계산 제약으로 유지해 현장 결정이 초기화되지 않게 한다.
- 배정 보드는 작업 초안으로 다루되 표시 전용 필드를 제외한 `inputHash`와 `revision`으로 낙관적 동시성 제어를 걸고, 잘린 원본 입력(`Truncated`)은 계산을 거부한다.
- 성수기 단일 컴포넌트 결합과 비정량적 현장 선호 같은 한계는 타임아웃·범위 축소 가이드와 수동 고정 인터페이스로 보완해야 한다.
