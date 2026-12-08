/**
 * 지도 보기: MapLibre GL + OpenFreeMap 벡터 타일(OpenStreetMap 데이터).
 * 한강·도로·건물은 타일의 실제 지리 데이터이고, 경로 선은 계획(RouteResult)의 좌표를 그대로 그린다.
 * 좌표는 [경도, 위도] 순서(GeoJSON), 건물 높이는 타일의 render_height(m).
 * 타일을 못 받으면 빈 배경 위에 경로만 그리고 그 사실을 알린다(가짜 지도를 만들지 않는다).
 */
import maplibregl, { type GeoJSONSource, type LngLatBoundsLike, type StyleSpecification } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import type { Feature, FeatureCollection } from "geojson";
import type { Model, PlaceNode } from "./model";
import { hhmm } from "./model";

const STYLE_URL = "https://tiles.openfreemap.org/styles/positron";
const KO_FONT = "'Apple SD Gothic Neo','Malgun Gothic','Noto Sans KR','Noto Sans CJK KR',sans-serif";

export interface GeoMapHandlers {
  onSelectStore(id: string): void;
  onSelectPlace(id: string): void;
  onBaseMapStatus(ok: boolean, message?: string): void;
}

type Padding = { top: number; bottom: number; left: number; right: number };

async function loadStyle(): Promise<{ style: StyleSpecification; ok: boolean }> {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    const res = await fetch(STYLE_URL, { signal: ctl.signal, referrerPolicy: "no-referrer" });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const style = (await res.json()) as StyleSpecification;
    // 한국어 이름을 먼저(없으면 원래 이름)
    for (const l of style.layers) {
      if (l.type === "symbol" && l.layout && "text-field" in l.layout && l.id !== "highway-shield-non-us" && !l.id.startsWith("highway-shield") && !l.id.startsWith("road_shield")) {
        (l.layout as Record<string, unknown>)["text-field"] = ["coalesce", ["get", "name:ko"], ["get", "name"]];
      }
    }
    // 납작한 건물 면 → 높이가 있는 3D 건물(타일의 render_height). 줌 15부터.
    const i = style.layers.findIndex((l) => l.id === "building");
    if (i >= 0) {
      style.layers.splice(i, 1, {
        id: "building-3d",
        type: "fill-extrusion",
        source: "openmaptiles",
        "source-layer": "building",
        minzoom: 14,
        paint: {
          "fill-extrusion-color": "#E3E6EA",
          "fill-extrusion-height": ["interpolate", ["linear"], ["zoom"], 14, 0, 15.5, ["coalesce", ["get", "render_height"], 6]],
          "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
          "fill-extrusion-opacity": 0.85
        }
      } as never);
    }
    return { style, ok: true };
  } catch {
    return {
      ok: false,
      style: {
        version: 8,
        glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
        sources: {},
        layers: [{ id: "bg", type: "background", paint: { "background-color": "#F1F2F4" } }]
      }
    };
  }
}

export class GeoMap {
  private map!: maplibregl.Map;
  private ready: Promise<void>;
  private model?: Model;
  private markers = new Map<string, { marker: maplibregl.Marker; el: HTMLElement; place: PlaceNode }>();
  private mover?: maplibregl.Marker;
  private padding: Padding = { top: 24, bottom: 24, left: 24, right: 24 };
  private selected: string | null = null;

  constructor(private el: HTMLElement, private h: GeoMapHandlers) {
    this.ready = this.init();
  }

  private async init() {
    const { style, ok } = await loadStyle();
    this.map = new maplibregl.Map({
      container: this.el,
      style,
      center: [126.98, 37.53],
      zoom: 10.5,
      pitch: 40,
      bearing: -12,
      maxPitch: 60,
      attributionControl: false,
      localIdeographFontFamily: KO_FONT,
      dragRotate: true,
      cooperativeGestures: false
    });
    // 저작권 표시: 스타일에 든 "OpenFreeMap © OpenMapTiles Data from OpenStreetMap". 타일을 못 받으면 직접 넣는다.
    this.map.addControl(
      new maplibregl.AttributionControl(
        ok
          ? { compact: true }
          : { compact: true, customAttribution: "배경 지도 없음 · 경로 데이터: OpenStreetMap 기여자(ODbL)" }
      ),
      "bottom-right"
    );
    this.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true, showZoom: true }), "top-right");
    let tileErrors = 0;
    this.map.on("error", () => {
      tileErrors++;
      if (tileErrors === 3) this.h.onBaseMapStatus(false, "배경 지도 일부를 불러오지 못했어요. 경로 선과 역 위치는 계획 데이터 그대로예요.");
    });
    await new Promise<void>((ok) => this.map.once("load", () => ok()));
    this.h.onBaseMapStatus(ok, ok ? undefined : "배경 지도(OpenFreeMap)를 불러오지 못했어요. 빈 배경 위에 경로만 보여 드려요.");
    this.addLayers();
    this.map.on("moveend", () => this.declutter());
    this.map.on("zoomend", () => this.declutter());
  }

  /** 지도 표시 이름표가 서로 겹치지 않게: 일정 장소 > 출발지 > 고른 매장 순으로 남기고, 겹치면 점만 둔다 */
  private declutter() {
    const z = this.map.getZoom();
    const rank = (k: string, sel: boolean) => (sel ? 0 : k === "stop" ? 1 : k === "origin" ? 2 : 3);
    const items = [...this.markers.entries()].sort(
      (a, b) => rank(a[1].place.kind, a[0] === this.selected) - rank(b[1].place.kind, b[0] === this.selected)
    );
    const kept: DOMRect[] = [];
    for (const [id, { el, place }] of items) {
      el.classList.remove("compact");
      const wantText = place.kind !== "store" || id === this.selected || z >= 13.5;
      if (!wantText) { el.classList.add("compact"); continue; }
      const r = el.getBoundingClientRect();
      if (kept.some((k) => r.left < k.right + 4 && r.right > k.left - 4 && r.top < k.bottom + 2 && r.bottom > k.top - 2)) el.classList.add("compact");
      else kept.push(r);
    }
  }

  private addLayers() {
    const m = this.map;
    const empty = { type: "FeatureCollection", features: [] } as FeatureCollection;
    m.addSource("route", { type: "geojson", data: empty });
    m.addSource("stations", { type: "geojson", data: empty });
    m.addSource("places", { type: "geojson", data: empty });
    // 선 아래 흰 테두리 → 지하철 선(노선색) → 도보 점선
    m.addLayer({ id: "route-casing", type: "line", source: "route", filter: ["==", ["get", "kind"], "ride"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#FFFFFF", "line-width": ["interpolate", ["linear"], ["zoom"], 10, 6, 15, 12] } });
    m.addLayer({
      id: "route-ride",
      type: "line",
      source: "route",
      filter: ["==", ["get", "kind"], "ride"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], 10, 3.5, 15, 8], "line-opacity": ["case", ["get", "dim"], 0.35, 1] }
    });
    m.addLayer({
      id: "route-walk",
      type: "line",
      source: "route",
      filter: ["in", ["get", "kind"], ["literal", ["walk", "transfer"]]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], 10, 2, 15, 4], "line-dasharray": [0.6, 1.8], "line-opacity": ["case", ["get", "dim"], 0.35, 0.95] }
    });
    m.addLayer({
      id: "route-est",
      type: "line",
      source: "route",
      filter: ["==", ["get", "kind"], "estimate"],
      layout: { "line-cap": "butt" },
      paint: { "line-color": ["get", "color"], "line-width": 3, "line-dasharray": [3, 2] }
    });
    // 지나는 역(작은 점) / 타고 내리고 갈아타는 역(큰 점 + 이름)
    m.addLayer({
      id: "stations-mid",
      type: "circle",
      source: "stations",
      filter: ["==", ["get", "role"], "mid"],
      minzoom: 11.5,
      paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 11.5, 2, 15, 4], "circle-color": "#FFFFFF", "circle-stroke-color": ["get", "color"], "circle-stroke-width": 1.5 }
    });
    m.addLayer({
      id: "stations-key",
      type: "circle",
      source: "stations",
      filter: ["!=", ["get", "role"], "mid"],
      paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 4.5, 15, 7], "circle-color": "#FFFFFF", "circle-stroke-color": ["get", "color"], "circle-stroke-width": 3 }
    });
    // 장소 표시(HTML)가 차지하는 자리를 지도 글자 배치에 알려 역 이름이 그 밑에 겹치지 않게 한다(보이지 않는 글자)
    m.addLayer({
      id: "places-shadow",
      type: "symbol",
      source: "places",
      layout: {
        "text-field": ["get", "box"],
        "text-size": 13,
        "text-line-height": 1.3,
        "text-anchor": "left",
        "text-offset": [-1, 0],
        "text-justify": "left",
        "text-allow-overlap": true,
        "text-ignore-placement": false,
        "text-padding": 4,
        "text-font": ["Noto Sans Bold"]
      },
      paint: { "text-opacity": 0 }
    });
    m.addLayer({
      id: "stations-mid-label",
      type: "symbol",
      source: "stations",
      filter: ["==", ["get", "role"], "mid"],
      minzoom: 13,
      layout: { "text-field": ["get", "name"], "text-size": 12, "text-offset": [0, 1.1], "text-anchor": "top", "text-optional": true, "text-font": ["Noto Sans Regular"] },
      paint: { "text-color": "#4B5360", "text-halo-color": "#FFFFFF", "text-halo-width": 1.6 }
    });
    m.addLayer({
      id: "stations-key-label",
      type: "symbol",
      source: "stations",
      filter: ["!=", ["get", "role"], "mid"],
      layout: {
        // 멀리서는 역 이름만, 가까이에서 "· 2호선 승차" 같은 설명까지
        "text-field": ["step", ["zoom"], ["get", "name"], 12.5, ["get", "label"]],
        "text-size": 13,
        "text-variable-anchor": ["left", "right", "top", "bottom"],
        "text-radial-offset": 0.9,
        "text-justify": "auto",
        "text-font": ["Noto Sans Bold"],
        "symbol-sort-key": ["get", "rank"]
      },
      paint: { "text-color": "#1B1F24", "text-halo-color": "#FFFFFF", "text-halo-width": 2 }
    });
  }

  async setModel(model: Model, opts: { fit: boolean }) {
    await this.ready;
    this.model = model;
    const routeFeatures: Feature[] = model.segs.map((s) => ({
      type: "Feature",
      properties: { kind: s.kind, color: s.color, key: s.key, dim: false },
      geometry: { type: "LineString", coordinates: s.geometry }
    }));
    (this.map.getSource("route") as GeoJSONSource).setData({ type: "FeatureCollection", features: routeFeatures });

    // 역: 같은 역이 여러 번 나오면(환승) 하나로
    const st = new Map<string, { name: string; lat: number; lng: number; color: string; role: string; label: string; rank: number }>();
    for (const s of model.segs) {
      if (s.kind !== "ride") continue;
      s.stops.forEach((p, i) => {
        const key = `${p.name}|${p.lat.toFixed(4)}`;
        const edge = i === 0 || i === s.stops.length - 1;
        const prev = st.get(key);
        const role = edge ? "key" : "mid";
        if (!prev || (prev.role === "mid" && role === "key")) {
          st.set(key, { name: p.name, lat: p.lat, lng: p.lng, color: s.color, role, label: `${p.name}`, rank: edge ? 0 : 1 });
        }
      });
      const a = s.stops[0], b = s.stops[s.stops.length - 1];
      if (a) st.get(`${a.name}|${a.lat.toFixed(4)}`)!.label = `${a.name} · ${s.name} 승차`;
      if (b) {
        const e = st.get(`${b.name}|${b.lat.toFixed(4)}`)!;
        if (!e.label.includes("승차")) e.label = `${b.name} · 하차`;
      }
    }
    // 환승역 표시: 다른 노선으로 바뀌는 역(좌표가 조금 다른 승강장도 이름으로 묶는다)
    for (let i = 1; i < model.segs.length - 1; i++) {
      const s = model.segs[i];
      if (s.kind !== "transfer") continue;
      const prev = model.segs[i - 1], next = model.segs[i + 1];
      const keyA = [...st.keys()].find((k) => k.startsWith(`${s.from.name}|`));
      if (keyA) st.get(keyA)!.label = `${s.from.name} · ${prev.name}→${next.name} 환승`;
      const keyB = [...st.keys()].find((k) => k.startsWith(`${s.to.name}|`) && k !== keyA);
      if (keyB) st.delete(keyB);
    }
    (this.map.getSource("stations") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: [...st.values()].map((p) => ({ type: "Feature", properties: p, geometry: { type: "Point", coordinates: [p.lng, p.lat] } }))
    });

    (this.map.getSource("places") as GeoJSONSource).setData({
      type: "FeatureCollection",
      features: model.places
        .filter((p) => p.kind !== "store" || model.chosenStoreIds.has(p.id))
        .map((p) => {
          const title = p.kind === "origin" ? `출발 ${p.name}` : p.kind === "stop" ? `${p.order} ${p.label} · ${p.name}` : "쿠폰";
          const sub = p.kind === "store" ? "" : "\n00:00 도착 · 00:00까지";
          return { type: "Feature", properties: { box: `${title}${sub}` }, geometry: { type: "Point", coordinates: [p.lng, p.lat] } };
        })
    });
    this.renderMarkers(model);
    if (opts.fit) this.fitAll(false);
  }

  private renderMarkers(model: Model) {
    for (const { marker } of this.markers.values()) marker.remove();
    this.markers.clear();
    for (const p of model.places) {
      const chosen = p.kind === "store" && model.chosenStoreIds.has(p.id);
      if (p.kind === "store" && !chosen) continue; // 고르지 않은 후보 매장은 지도에 올리지 않는다(목록에서 확인)
      const el = document.createElement("button");
      el.type = "button";
      el.className = `pin pin-${p.kind}`;
      if (p.kind === "store") {
        el.innerHTML = `<span class="pin-dot" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 8h16v3a2 2 0 0 0 0 4v3H4v-3a2 2 0 0 0 0-4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg></span><span class="pin-text"><b>${esc(p.name)}</b><small>${esc(p.arrive ?? "")} 들르기</small></span>`;
        el.setAttribute("aria-label", `쿠폰 매장 ${p.name}, ${p.arrive ?? ""} 도착`);
        el.addEventListener("click", (e) => { e.stopPropagation(); this.h.onSelectStore(p.id); });
      } else {
        const tag = p.kind === "origin" ? "출발" : String(p.order);
        const time = p.kind === "origin" ? `${p.depart ?? ""} 출발` : `${p.arrive ?? ""} 도착${p.arriveBy ? ` · ${p.arriveBy}까지` : ""}`;
        el.innerHTML = `<span class="pin-dot" aria-hidden="true">${esc(tag)}</span><span class="pin-text"><b>${esc(p.kind === "origin" ? p.name : `${p.label} · ${p.name}`)}</b><small class="${p.onTime === false ? "late" : ""}">${esc(time)}</small></span>`;
        el.setAttribute("aria-label", `${p.kind === "origin" ? "출발지" : `${p.order}번째 장소`} ${p.label} ${p.name}, ${time}`);
        el.addEventListener("click", (e) => { e.stopPropagation(); this.h.onSelectPlace(p.id); });
      }
      const marker = new maplibregl.Marker({ element: el, anchor: "left", offset: [-14, 0] }).setLngLat([p.lng, p.lat]).addTo(this.map);
      this.markers.set(p.id, { marker, el, place: p });
    }
    this.select(this.selected);
    requestAnimationFrame(() => this.declutter());
  }

  select(storeId: string | null) {
    this.selected = storeId;
    for (const [id, { el, place }] of this.markers) {
      if (place.kind !== "store") continue;
      el.classList.toggle("is-selected", id === storeId);
      el.setAttribute("aria-pressed", String(id === storeId));
    }
    if (!this.model || !this.map.getSource("route")) return;
    // 매장을 고르면 그 매장을 지나는 이동(같은 원래 이동의 경유 조각)만 진하게
    const leg = storeId ? this.model.segs.find((s) => s.legPart === "to_store" && s.to.name && this.storeLeg(storeId) === s.legIndex)?.legIndex : undefined;
    const features: Feature[] = this.model.segs.map((s) => ({
      type: "Feature",
      properties: { kind: s.kind, color: s.color, key: s.key, dim: leg !== undefined && s.legIndex !== leg },
      geometry: { type: "LineString", coordinates: s.geometry }
    }));
    (this.map.getSource("route") as GeoJSONSource).setData({ type: "FeatureCollection", features });
    this.declutter();
  }

  private storeLeg(storeId: string): number | undefined {
    const p = this.model?.places.find((x) => x.id === storeId);
    if (!p) return undefined;
    // 매장으로 가는 조각의 끝 좌표가 매장 좌표인 이동
    return this.model!.segs.find((s) => s.legPart === "to_store" && Math.abs(s.to.lat - p.lat) < 1e-6 && Math.abs(s.to.lng - p.lng) < 1e-6)?.legIndex;
  }

  async focusPlace(id: string) {
    await this.ready;
    const p = this.model?.places.find((x) => x.id === id);
    if (!p) return;
    this.map.easeTo({ center: [p.lng, p.lat], zoom: Math.max(this.map.getZoom(), 15.2), pitch: 50, padding: this.padding, duration: reduced() ? 0 : 700 });
  }

  async fitAll(animate = true) {
    await this.ready;
    if (!this.model) return;
    const pts: [number, number][] = [];
    for (const s of this.model.segs) pts.push(...s.geometry);
    for (const p of this.model.places) if (p.kind !== "store" || this.model.chosenStoreIds.has(p.id)) pts.push([p.lng, p.lat]);
    if (!pts.length) return;
    let w = 180, s = 90, e = -180, n = -90;
    for (const [x, y] of pts) { w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y); }
    const bounds: LngLatBoundsLike = [[w, s], [e, n]];
    // 이름표가 잘리지 않게 오른쪽 여유를 더 준다
    const narrow = this.el.clientWidth < 600;
    const pad = { ...this.padding, right: this.padding.right + (narrow ? 64 : 120), top: this.padding.top + 16, bottom: this.padding.bottom + 16, left: this.padding.left + (narrow ? 8 : 24) };
    this.map.fitBounds(bounds, { padding: pad, pitch: 35, bearing: -12, duration: animate && !reduced() ? 800 : 0, maxZoom: 15.5 });
  }

  setPadding(p: Partial<Padding>) {
    this.padding = { ...this.padding, ...p };
  }

  /** 재생 위치. null이면 숨긴다 */
  async setMover(pos: { lng: number; lat: number } | null, t?: number, follow = false) {
    await this.ready;
    if (!pos) { this.mover?.remove(); this.mover = undefined; return; }
    if (!this.mover) {
      const el = document.createElement("div");
      el.className = "mover";
      el.innerHTML = '<span class="mover-dot"></span><span class="mover-time"></span>';
      this.mover = new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([pos.lng, pos.lat]).addTo(this.map);
    }
    this.mover.setLngLat([pos.lng, pos.lat]);
    if (t !== undefined) (this.mover.getElement().querySelector(".mover-time") as HTMLElement).textContent = hhmm(t);
    if (follow) this.map.easeTo({ center: [pos.lng, pos.lat], duration: 0, padding: this.padding });
  }

  resize() {
    this.map?.resize();
  }
}

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
function esc(s: unknown) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
