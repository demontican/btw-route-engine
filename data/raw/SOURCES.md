# 원본 데이터 출처

| 파일 | 출처 | 기준일 | 라이선스 |
|---|---|---|---|
| `seoul_metro_transfer_20260831.csv` | 공공데이터포털 "서울교통공사_환승역거리 소요시간 정보" (https://www.data.go.kr/data/15044419/fileData.do) | 2026-08-31 | 이용허락범위 제한 없음 |
| `osm_rail_routes.json` | OpenStreetMap, Overpass API로 추출(`scripts/fetch-osm-rail.ts`) | 추출 시각은 파일 안 `osm3s.timestamp_osm_base` | ODbL 1.0, © OpenStreetMap contributors |

`osm_rail_routes.json`에는 `route=subway|light_rail` 관계와 함께 `route=train service=commuter`(신분당·수인분당·경의중앙·공항철도·경강·경춘·서해 등)와 이름에 "광역급행철도"가 든 관계(GTX-A)를 받는다. 2026-12-08 추출본: OSM 기준 2026-12-08T10:54:43Z, 관계 205개.

## 가공 데이터

`src/day/data/line-graph.json`은 `npm run data:lines`(`scripts/build-line-graph.ts`)로 위 두 파일에서 만든다.

- 역: 이름 정규화(괄호 안은 별칭, 끝의 "역" 무시) 후 800m 안 같은 이름끼리 합침. 급행 관계는 뺌.
- 인접 역: 관계의 정차 순서. 중간 역이 빠진 건너뛰기 간선(다른 경로가 직선 × 1.35 + 200m 이내)은 버림.
- 선로 모양: 관계의 선로 way를 이어 정차역 사이를 잘라 6m 간격으로 단순화.
- 분기역 통과 규칙(through), 환승(CSV 시간이 있으면 그 값, 없으면 -1 → 엔진이 5분 가정).
- 결과: 노선 20, 역 592, 승강장 723, 간선 705(모두 선로 모양 있음), 환승 158(CSV 시간 96).

환승소요시간은 서울교통공사가 최단 환승거리 ÷ 보행속도 1.2m/s로 산출한 값이다. 역간 운행시간 공개 파일(서울열린데이터광장 OA-12034)은 2026-12-08 확인 시 "서비스 종료" 상태였고, 같은 내용의 오픈API는 키 발급이 필요해 받지 못했다.
