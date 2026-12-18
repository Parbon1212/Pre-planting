"use strict";

// 区画の色。標準地図（白っぽい背景）と航空写真（緑・茶の暗い背景）のどちらでも
// 埋もれにくい、彩度の高い色だけを使う。茶・濃紺など暗い色や、森林に溶ける濃い緑は避ける。
// 見やすい色から順に並べている（区画が少ないときほど見やすい色が使われる）。
const PLOT_COLORS = [
  "#ff6d00", // オレンジ
  "#2979ff", // 青
  "#ff1744", // 赤
  "#d500f9", // マゼンタ
  "#00b8d4", // シアン
  "#ffc400", // 黄
  "#7c4dff", // 紫
  "#00e676", // 明るい緑
];

const MAX_DOTS = 2000; // 地図上に描画する点数の上限（多すぎるとブラウザが重くなるため）
const MAX_MAP_ZOOM = 22;

const DEFAULT_LAT = 32.88158479139884;
const DEFAULT_LNG = 130.73541207830417;

let nextPlotId = 1;
function createPlot(overrides = {}) {
  const id = nextPlotId++;
  return Object.assign(
    {
      id,
      type: "rect", // "rect"（方形） | "dots"（ドット配置）
      // 表示名・色は plotName()/plotColor() で「現在の並び順」から都度計算する
      // （IDのまま固定すると、削除・再作成のたびに番号や色がずれてしまうため）。
      lat: DEFAULT_LAT,
      lng: DEFAULT_LNG,

      // --- 方形（rect）用 ---
      width: 100, // 横方向（回転前は東西）の長さ [m]
      height: 100, // 縦方向（回転前は南北）の長さ [m]
      rotation: 0, // 北から時計回りの回転角度 [度]
      lock: null, // "width" | "height" | "area" | null — 固定する値

      // --- ドット配置（dots）用 ---
      colSpacing: 5, // 列方向（東西）の点間距離 [m]
      rowSpacing: 5, // 行方向（南北）の点間距離 [m]
      cols: 10, // 列数（基準点から東方向）
      rows: 10, // 行数（基準点から北方向）
      azimuth: 0, // 北から時計回りの回転角度 [度]
    },
    overrides
  );
}

let plots = [];
let activePlotId = null;

function getActivePlot() {
  return plots.find((p) => p.id === activePlotId) || null;
}

function plotName(plot) {
  const n = plots.indexOf(plot) + 1;
  return plot.type === "dots" ? `区画${n}・ドット` : `区画${n}`;
}

function plotColor(plot) {
  return PLOT_COLORS[plots.indexOf(plot) % PLOT_COLORS.length];
}

let map = null;
let layerControl = null;
let geoTiffLayer = null;
const drawings = new Map(); // plotId -> { polygon, dotMarkers, label, marker }

const el = {
  controls: document.getElementById("controls"),
  mapError: document.getElementById("mapError"),
  tabBar: document.getElementById("tabBar"),
  geoTiffInput: document.getElementById("geoTiffInput"),
  geoTiffChooseBtn: document.getElementById("geoTiffChooseBtn"),
  geoTiffRemoveBtn: document.getElementById("geoTiffRemoveBtn"),
  geoTiffStatus: document.getElementById("geoTiffStatus"),
  addRectPlotBtn: document.getElementById("addRectPlotBtn"),
  addDotsPlotBtn: document.getElementById("addDotsPlotBtn"),
  deletePlotBtn: document.getElementById("deletePlotBtn"),
  exportJsonBtn: document.getElementById("exportJsonBtn"),
  exportFileNameInput: document.getElementById("exportFileNameInput"),
  importJsonBtn: document.getElementById("importJsonBtn"),
  importJsonInput: document.getElementById("importJsonInput"),
  importStatus: document.getElementById("importStatus"),
  baseFields: document.getElementById("baseFields"),
  latInput: document.getElementById("latInput"),
  lngInput: document.getElementById("lngInput"),

  rectFields: document.getElementById("rectFields"),
  heightInput: document.getElementById("heightInput"),
  widthInput: document.getElementById("widthInput"),
  areaInput: document.getElementById("areaInput"),
  rotationInput: document.getElementById("rotationInput"),

  dotsFields: document.getElementById("dotsFields"),
  colSpacingInput: document.getElementById("colSpacingInput"),
  rowSpacingInput: document.getElementById("rowSpacingInput"),
  colsInput: document.getElementById("colsInput"),
  rowsInput: document.getElementById("rowsInput"),
  azimuthInput: document.getElementById("azimuthInput"),

  resultSection: document.getElementById("resultSection"),
  resultBox: document.getElementById("resultBox"),
  resultArea: document.getElementById("resultArea"),
  resultPerimeter: document.getElementById("resultPerimeter"),
  cornerList: document.getElementById("cornerList"),

  dotsResultBox: document.getElementById("dotsResultBox"),
  resultPointCount: document.getElementById("resultPointCount"),
  resultGridSize: document.getElementById("resultGridSize"),
  dotsCapHint: document.getElementById("dotsCapHint"),
  dotsCornerList: document.getElementById("dotsCornerList"),

  resultTotalArea: document.getElementById("resultTotalArea"),
  resultPlotCount: document.getElementById("resultPlotCount"),
  lockBtns: document.querySelectorAll(".lock-btn"),
};

function areaHaOf(width, height) {
  return (width * height) / 10000;
}

// 選択中の区画の「面積」。方形はそのままの面積、ドットは点間の外接矩形の面積とする。
function plotAreaHa(plot) {
  if (plot.type === "dots") {
    const w = Math.max(0, Math.round(plot.cols) - 1) * plot.colSpacing;
    const h = Math.max(0, Math.round(plot.rows) - 1) * plot.rowSpacing;
    return areaHaOf(w, h);
  }
  return areaHaOf(plot.width, plot.height);
}

function normalizeAngle(deg) {
  return ((deg % 360) + 360) % 360;
}

// 東西・南北のローカルオフセット(m)を、指定した角度(北から時計回り)で回転させる
function rotateOffset(x, y, rotationDeg) {
  const rad = (rotationDeg * Math.PI) / 180;
  const rx = x * Math.cos(rad) + y * Math.sin(rad);
  const ry = -x * Math.sin(rad) + y * Math.cos(rad);
  return { x: rx, y: ry };
}

// 基準点から東(x)・北(y)方向のオフセット[m]だけ離れた地点の緯度経度。
// WGS84楕円体上のVincenty順解法で求める（現場ナビ側のサーバー計算とmm単位で一致させるため）。
const WGS84_A = 6378137;
const WGS84_F = 1 / 298.257223563;
const WGS84_B = WGS84_A * (1 - WGS84_F);

function offsetToLatLng(base, x, y) {
  const distance = Math.sqrt(x * x + y * y);
  if (distance === 0) return { lat: base.lat, lng: base.lng };

  const alpha1 = Math.atan2(x, y); // 北から時計回りの方位角
  const sinAlpha1 = Math.sin(alpha1);
  const cosAlpha1 = Math.cos(alpha1);
  const tanU1 = (1 - WGS84_F) * Math.tan((base.lat * Math.PI) / 180);
  const cosU1 = 1 / Math.sqrt(1 + tanU1 * tanU1);
  const sinU1 = tanU1 * cosU1;
  const sigma1 = Math.atan2(tanU1, cosAlpha1);
  const sinAlpha = cosU1 * sinAlpha1;
  const cosSqAlpha = 1 - sinAlpha * sinAlpha;
  const uSq = (cosSqAlpha * (WGS84_A * WGS84_A - WGS84_B * WGS84_B)) / (WGS84_B * WGS84_B);
  const A = 1 + (uSq / 16384) * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
  const B = (uSq / 1024) * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));

  let sigma = distance / (WGS84_B * A);
  let sigmaPrev;
  let cos2SigmaM, sinSigma, cosSigma;
  let iterations = 0;
  do {
    cos2SigmaM = Math.cos(2 * sigma1 + sigma);
    sinSigma = Math.sin(sigma);
    cosSigma = Math.cos(sigma);
    const deltaSigma = B * sinSigma * (cos2SigmaM + (B / 4) * (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) -
      (B / 6) * cos2SigmaM * (-3 + 4 * sinSigma * sinSigma) * (-3 + 4 * cos2SigmaM * cos2SigmaM)));
    sigmaPrev = sigma;
    sigma = distance / (WGS84_B * A) + deltaSigma;
  } while (Math.abs(sigma - sigmaPrev) > 1e-12 && ++iterations < 100);

  const tmp = sinU1 * sinSigma - cosU1 * cosSigma * cosAlpha1;
  const latitude2 = Math.atan2(
    sinU1 * cosSigma + cosU1 * sinSigma * cosAlpha1,
    (1 - WGS84_F) * Math.sqrt(sinAlpha * sinAlpha + tmp * tmp)
  );
  const lambda = Math.atan2(sinSigma * sinAlpha1, cosU1 * cosSigma - sinU1 * sinSigma * cosAlpha1);
  const C = (WGS84_F / 16) * cosSqAlpha * (4 + WGS84_F * (4 - 3 * cosSqAlpha));
  const L = lambda - (1 - C) * WGS84_F * sinAlpha *
    (sigma + C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));

  return {
    lat: (latitude2 * 180) / Math.PI,
    lng: base.lng + (L * 180) / Math.PI,
  };
}

// offsetToLatLng の逆：2点間の測地線距離[m]と、始点での方位角(北から時計回り[度])。
// WGS84楕円体上のVincenty逆解法。JSON読み込みで方形区画の寸法・回転を復元するのに使う。
function inverseGeodesic(p1, p2) {
  const L = ((p2.lng - p1.lng) * Math.PI) / 180;
  const U1 = Math.atan((1 - WGS84_F) * Math.tan((p1.lat * Math.PI) / 180));
  const U2 = Math.atan((1 - WGS84_F) * Math.tan((p2.lat * Math.PI) / 180));
  const sinU1 = Math.sin(U1), cosU1 = Math.cos(U1);
  const sinU2 = Math.sin(U2), cosU2 = Math.cos(U2);

  let lambda = L;
  let lambdaPrev;
  let sinLambda, cosLambda, sinSigma, cosSigma, sigma, sinAlpha, cosSqAlpha, cos2SigmaM;
  let iterations = 0;
  do {
    sinLambda = Math.sin(lambda);
    cosLambda = Math.cos(lambda);
    const t1 = cosU2 * sinLambda;
    const t2 = cosU1 * sinU2 - sinU1 * cosU2 * cosLambda;
    sinSigma = Math.sqrt(t1 * t1 + t2 * t2);
    if (sinSigma === 0) return { distance: 0, azimuth: 0 }; // 同一地点
    cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLambda;
    sigma = Math.atan2(sinSigma, cosSigma);
    sinAlpha = (cosU1 * cosU2 * sinLambda) / sinSigma;
    cosSqAlpha = 1 - sinAlpha * sinAlpha;
    cos2SigmaM = cosSqAlpha !== 0 ? cosSigma - (2 * sinU1 * sinU2) / cosSqAlpha : 0;
    const C = (WGS84_F / 16) * cosSqAlpha * (4 + WGS84_F * (4 - 3 * cosSqAlpha));
    lambdaPrev = lambda;
    lambda = L + (1 - C) * WGS84_F * sinAlpha *
      (sigma + C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));
  } while (Math.abs(lambda - lambdaPrev) > 1e-12 && ++iterations < 100);

  const uSq = (cosSqAlpha * (WGS84_A * WGS84_A - WGS84_B * WGS84_B)) / (WGS84_B * WGS84_B);
  const A = 1 + (uSq / 16384) * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
  const B = (uSq / 1024) * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));
  const deltaSigma = B * sinSigma * (cos2SigmaM + (B / 4) * (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) -
    (B / 6) * cos2SigmaM * (-3 + 4 * sinSigma * sinSigma) * (-3 + 4 * cos2SigmaM * cos2SigmaM)));

  const alpha1 = Math.atan2(cosU2 * sinLambda, cosU1 * sinU2 - sinU1 * cosU2 * cosLambda);
  return {
    distance: WGS84_B * A * (sigma - deltaSigma),
    azimuth: normalizeAngle((alpha1 * 180) / Math.PI),
  };
}

function computeCornersFromDims(base, width, height, rotationDeg) {
  const localCorners = [
    [0, 0],
    [width, 0],
    [width, height],
    [0, height],
  ];
  return localCorners.map(([x, y]) => {
    const rotated = rotateOffset(x, y, rotationDeg);
    return offsetToLatLng(base, rotated.x, rotated.y);
  });
}

function computeCorners(plot) {
  return computeCornersFromDims(plot, plot.width, plot.height, plot.rotation);
}

// ドット配置の外接矩形の4隅（範囲の目安・地図フィット用）
function computeDotGridCorners(plot) {
  const width = Math.max(0, Math.round(plot.cols) - 1) * plot.colSpacing;
  const height = Math.max(0, Math.round(plot.rows) - 1) * plot.rowSpacing;
  return computeCornersFromDims(plot, width, height, plot.azimuth);
}

// 植林番号。基準点を1とし、列ごとに北へ・南へと折り返して数える（蛇行順）。
// 例: 3行×3列なら 上段 3 4 9 / 中段 2 5 8 / 下段 1 6 7
function plantingNumber(row, col, rows) {
  const rowInCol = col % 2 === 0 ? row : rows - 1 - row;
  return col * rows + rowInCol + 1;
}

// ドット1点ずつの座標（基準点=原点、東方向に列、北方向に行）。limit点で打ち切る。
function computeDotPositions(plot, limit = MAX_DOTS) {
  const rows = Math.max(1, Math.round(plot.rows));
  const cols = Math.max(1, Math.round(plot.cols));
  const points = [];
  outer: for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++) {
      if (points.length >= limit) break outer;
      const rotated = rotateOffset(j * plot.colSpacing, i * plot.rowSpacing, plot.azimuth);
      const pos = offsetToLatLng(plot, rotated.x, rotated.y);
      pos.number = plantingNumber(i, j, rows);
      points.push(pos);
    }
  }
  return points;
}

function syncFormFromActivePlot() {
  const p = getActivePlot();

  if (!p) {
    el.baseFields.hidden = true;
    el.rectFields.hidden = true;
    el.dotsFields.hidden = true;
    el.resultSection.hidden = true;
    return;
  }
  el.baseFields.hidden = false;
  el.resultSection.hidden = false;

  el.latInput.value = p.lat.toFixed(6);
  el.lngInput.value = p.lng.toFixed(6);

  const isDots = p.type === "dots";
  el.rectFields.hidden = isDots;
  el.dotsFields.hidden = !isDots;
  el.resultBox.hidden = isDots;
  el.dotsResultBox.hidden = !isDots;

  if (isDots) {
    el.colSpacingInput.value = round2(p.colSpacing);
    el.rowSpacingInput.value = round2(p.rowSpacing);
    el.colsInput.value = p.cols;
    el.rowsInput.value = p.rows;
    el.azimuthInput.value = round2(p.azimuth);
  } else {
    el.widthInput.value = round2(p.width);
    el.heightInput.value = round2(p.height);
    el.areaInput.value = round2(areaHaOf(p.width, p.height));
    el.rotationInput.value = round2(p.rotation);
  }
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function recenterMap(lat, lng) {
  map.setView([lat, lng], map.getZoom());
}

function syncLockUI() {
  const plot = getActivePlot();
  const lock = plot && plot.type === "rect" ? plot.lock : null;
  el.heightInput.disabled = lock === "height";
  el.widthInput.disabled = lock === "width";
  el.areaInput.disabled = lock === "area";

  el.lockBtns.forEach((btn) => {
    const isActive = btn.dataset.field === lock;
    btn.classList.toggle("active", isActive);
    btn.textContent = isActive ? "🔒" : "🔓";
  });
}

function setLock(field) {
  const plot = getActivePlot();
  if (!plot || plot.type !== "rect") return;
  plot.lock = plot.lock === field ? null : field;
  syncLockUI();
}

function removePlotDrawing(id) {
  const d = drawings.get(id);
  if (!d) return;
  [d.polygon, d.marker, d.label, d.rotateHandle, ...(d.dotMarkers || [])]
    .filter(Boolean)
    .forEach((layer) => map.removeLayer(layer));
  drawings.delete(id);
}

// 回転ハンドルの幾何情報。方形は縦横、ドットは配置範囲の縦横を対角線とする。
function computeRotateHandleGeometry(plot) {
  let width, height;
  if (plot.type === "dots") {
    width = Math.max(0, Math.round(plot.cols) - 1) * plot.colSpacing;
    height = Math.max(0, Math.round(plot.rows) - 1) * plot.rowSpacing;
  } else {
    width = plot.width;
    height = plot.height;
  }
  if (width === 0 && height === 0) {
    width = 5;
    height = 5; // 寸法が0のときも掴めるよう仮の腕を確保
  }
  const radius = Math.sqrt(width * width + height * height);
  const baseHeadingDeg = normalizeAngle((Math.atan2(width, height) * 180) / Math.PI);
  return { radius, baseHeadingDeg };
}

function getPlotAngle(plot) {
  return plot.type === "dots" ? plot.azimuth : plot.rotation;
}

function getRotateHandlePosition(plot) {
  const { radius, baseHeadingDeg } = computeRotateHandleGeometry(plot);
  const heading = (normalizeAngle(baseHeadingDeg + getPlotAngle(plot)) * Math.PI) / 180;
  return offsetToLatLng(
    plot,
    radius * Math.sin(heading),
    radius * Math.cos(heading)
  );
}

// ドラッグ中はカーソル位置を優先し、終了時だけハンドルを所定の半径へ戻す。
function onRotateHandleDrag(plot, e, isFinal = false) {
  const cursor = e.latlng || e.target.getLatLng();
  const latitude1 = (plot.lat * Math.PI) / 180;
  const latitude2 = (cursor.lat * Math.PI) / 180;
  const longitudeDelta = ((cursor.lng - plot.lng) * Math.PI) / 180;
  const bearingToCursor = (Math.atan2(
    Math.sin(longitudeDelta) * Math.cos(latitude2),
    Math.cos(latitude1) * Math.sin(latitude2) -
      Math.sin(latitude1) * Math.cos(latitude2) * Math.cos(longitudeDelta)
  ) * 180) / Math.PI;
  const { baseHeadingDeg } = computeRotateHandleGeometry(plot);
  const newAngle = normalizeAngle(bearingToCursor - baseHeadingDeg);

  if (plot.type === "dots") {
    plot.azimuth = newAngle;
    el.azimuthInput.value = round2(newAngle);
  } else {
    plot.rotation = newAngle;
    el.rotationInput.value = round2(newAngle);
  }

  redrawPlot(plot, { syncRotateHandle: isFinal });
  updateResultBox();
}

function syncRotateHandle(plot, d, color, isActive) {
  if (!isActive) {
    if (d.rotateHandle) map.removeLayer(d.rotateHandle);
    return;
  }

  const handlePos = getRotateHandlePosition(plot);
  if (!d.rotateHandle) {
    d.rotateHandle = L.marker([handlePos.lat, handlePos.lng], {
      draggable: true,
      zIndexOffset: 1000,
      title: "ドラッグして角度を変更",
      icon: L.divIcon({
        className: "rotate-handle-icon",
        html: '<span class="rotate-handle"></span>',
        iconSize: [16, 16],
        iconAnchor: [8, 8],
      }),
    });
    d.rotateHandle.on("drag", (e) => onRotateHandleDrag(plot, e));
    d.rotateHandle.on("dragend", (e) => onRotateHandleDrag(plot, e, true));
  }
  d.rotateHandle.setLatLng([handlePos.lat, handlePos.lng]);
  if (!map.hasLayer(d.rotateHandle)) d.rotateHandle.addTo(map);
  d.rotateHandle.setIcon(L.divIcon({
    className: "rotate-handle-icon",
    html: `<span class="rotate-handle" style="border-color:${color}"></span>`,
    iconSize: [16, 16],
    iconAnchor: [8, 8],
  }));
}

function redrawDotsPlot(plot, d, color, isActive, syncRotationHandle) {
  const gridCorners = computeDotGridCorners(plot);

  // 点数が上限を超える場合は、点を描かずに方形区画と同じくグリッド範囲を多角形で描画する
  const total = Math.max(1, Math.round(plot.rows)) * Math.max(1, Math.round(plot.cols));
  const overCap = total > MAX_DOTS;
  if (overCap) {
    drawPlotPolygon(d, gridCorners, color, isActive);
  } else if (d.polygon) {
    map.removeLayer(d.polygon);
    d.polygon = null;
  }

  // 先頭の点（基準点そのもの）はドラッグ用マーカーと重なるため描画対象から除く
  const points = overCap ? [] : computeDotPositions(plot).slice(1);

  if (!d.dotMarkers) d.dotMarkers = [];
  while (d.dotMarkers.length < points.length) {
    d.dotMarkers.push(L.circleMarker([0, 0], { interactive: false }).addTo(map));
  }
  while (d.dotMarkers.length > points.length) {
    map.removeLayer(d.dotMarkers.pop());
  }

  points.forEach((pos, idx) => {
    const marker = d.dotMarkers[idx];
    marker.setLatLng([pos.lat, pos.lng]);
    marker.setStyle({
      // 選択していない区画も背景に埋もれないよう、濃さは保ち大きさで区別する
      radius: isActive ? 4.5 : 3.5,
      fillColor: color,
      fillOpacity: isActive ? 1 : 0.85,
      color,
      weight: isActive ? 1.5 : 1,
    });
  });

  const centerLat = gridCorners.reduce((sum, corner) => sum + corner.lat, 0) / gridCorners.length;
  const centerLng = gridCorners.reduce((sum, corner) => sum + corner.lng, 0) / gridCorners.length;
  updateAreaLabel(d, [centerLat, centerLng], `${plotName(plot)}: ${plot.rows * plot.cols}点`, color, isActive);

  if (syncRotationHandle) syncRotateHandle(plot, d, color, isActive);
}

function updateAreaLabel(d, position, text, color, isActive) {
  const labelHtml = document.createElement("div");
  labelHtml.className = "area-label";
  labelHtml.textContent = text;
  labelHtml.style.borderColor = color;
  labelHtml.style.opacity = isActive ? "1" : "0.9";
  labelHtml.style.fontWeight = isActive ? "700" : "600";
  const icon = L.divIcon({
    className: "area-label-icon",
    html: labelHtml,
    iconSize: null,
  });
  if (!d.label) {
    d.label = L.marker(position, { icon, interactive: false, zIndexOffset: 500 });
  } else {
    d.label.setLatLng(position);
    d.label.setIcon(icon);
  }
  if (!map.hasLayer(d.label)) d.label.addTo(map);
}

// 区画の範囲を多角形で描画する（方形区画、および点数上限を超えたドット区画）
function drawPlotPolygon(d, corners, color, isActive) {
  // 選択していない区画も線は濃く保ち、線の太さと塗りの濃さで選択中と区別する
  const style = isActive
    ? { weight: 4, opacity: 1, fillOpacity: 0.35 }
    : { weight: 2.5, opacity: 0.95, fillOpacity: 0.2 };

  if (!d.polygon) {
    d.polygon = L.polygon(corners.map((corner) => [corner.lat, corner.lng]), {
      color,
      fillColor: color,
      ...style,
    }).addTo(map);
  } else {
    d.polygon.setLatLngs(corners.map((corner) => [corner.lat, corner.lng]));
    d.polygon.setStyle({ color, fillColor: color, ...style });
  }
}

function redrawRectPlot(plot, d, color, isActive, syncRotationHandle) {
  if (d.dotMarkers && d.dotMarkers.length) {
    d.dotMarkers.forEach((marker) => map.removeLayer(marker));
    d.dotMarkers = [];
  }

  const corners = computeCorners(plot);
  drawPlotPolygon(d, corners, color, isActive);

  const centerLat = corners.reduce((sum, corner) => sum + corner.lat, 0) / corners.length;
  const centerLng = corners.reduce((sum, corner) => sum + corner.lng, 0) / corners.length;
  updateAreaLabel(
    d,
    [centerLat, centerLng],
    `${plotName(plot)}: ${round2(areaHaOf(plot.width, plot.height))} ha`,
    color,
    isActive
  );

  if (syncRotationHandle) syncRotateHandle(plot, d, color, isActive);
}

// 基準点マーカーのドラッグ中・ドラッグ終了の両方で呼ぶ：位置を更新してこの区画だけ軽量に再描画する。
function onBaseMarkerDrag(plot, e) {
  plot.lat = e.latlng.lat;
  plot.lng = e.latlng.lng;
  el.latInput.value = plot.lat.toFixed(6);
  el.lngInput.value = plot.lng.toFixed(6);
  redrawPlot(plot);
  updateResultBox();
}

function redrawPlot(plot, { syncRotateHandle: shouldSyncRotateHandle = true } = {}) {
  const isActive = plot.id === activePlotId;

  let d = drawings.get(plot.id);
  if (!d) {
    d = {};
    drawings.set(plot.id, d);
  }

  const color = plotColor(plot);
  if (plot.type === "dots") {
    redrawDotsPlot(plot, d, color, isActive, shouldSyncRotateHandle);
  } else {
    redrawRectPlot(plot, d, color, isActive, shouldSyncRotateHandle);
  }

  // 基準点マーカーは方形・ドット共通（ドラッグで基準点を移動）
  if (isActive) {
    if (!d.marker) {
      d.marker = L.marker([plot.lat, plot.lng], {
        draggable: true,
        title: plotName(plot),
      });
      d.marker.on("drag", (e) => onBaseMarkerDrag(plot, e));
      d.marker.on("dragend", (e) => onBaseMarkerDrag(plot, e));
      d.marker.addTo(map);
    } else {
      d.marker.setLatLng([plot.lat, plot.lng]);
      if (!map.hasLayer(d.marker)) d.marker.addTo(map);
      const markerTitle = plotName(plot);
      d.marker.options.title = markerTitle;
      if (d.marker.getElement()) d.marker.getElement().setAttribute("title", markerTitle);
    }
  } else if (d.marker) {
    map.removeLayer(d.marker);
  }
}

function redrawAll() {
  if (!map) return;
  plots.forEach((plot) => redrawPlot(plot));
  updateResultBox();
  updateTotalArea();
}

function updateResultBox() {
  const p = getActivePlot();
  if (!p) return;

  if (p.type === "dots") {
    const total = Math.max(1, Math.round(p.rows)) * Math.max(1, Math.round(p.cols));
    el.resultPointCount.textContent = total;
    const w = round2(Math.max(0, Math.round(p.cols) - 1) * p.colSpacing);
    const h = round2(Math.max(0, Math.round(p.rows) - 1) * p.rowSpacing);
    el.resultGridSize.textContent = `${w} × ${h}`;
    el.dotsCapHint.hidden = total <= MAX_DOTS;

    el.dotsCornerList.innerHTML = "";
    computeDotGridCorners(p).forEach((c) => {
      const li = document.createElement("li");
      li.textContent = `${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}`;
      el.dotsCornerList.appendChild(li);
    });
    return;
  }

  el.resultArea.textContent = round2(areaHaOf(p.width, p.height));
  const perimeter = 2 * (p.width + p.height);
  el.resultPerimeter.textContent = round2(perimeter);

  el.cornerList.innerHTML = "";
  computeCorners(p).forEach((c) => {
    const li = document.createElement("li");
    li.textContent = `${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}`;
    el.cornerList.appendChild(li);
  });
}

function updateTotalArea() {
  const total = plots.reduce((sum, p) => sum + plotAreaHa(p), 0);
  el.resultTotalArea.textContent = round2(total);
  el.resultPlotCount.textContent = plots.length;
}

function fitPlots(targetPlots) {
  if (targetPlots.length === 0) return;
  const bounds = L.latLngBounds([]);
  targetPlots.forEach((plot) => {
    const corners = plot.type === "dots" ? computeDotGridCorners(plot) : computeCorners(plot);
    corners.forEach((corner) => bounds.extend([corner.lat, corner.lng]));
  });
  map.fitBounds(bounds, { padding: [48, 48] });
}

function fitAllPlots() {
  fitPlots(plots);
}

let dragSourcePlotId = null;

function renderTabs() {
  el.tabBar.innerHTML = "";

  if (plots.length === 0) {
    const hint = document.createElement("p");
    hint.className = "hint";
    hint.textContent = "区画がありません。下のボタンから追加してください。";
    el.tabBar.appendChild(hint);
    el.deletePlotBtn.disabled = true;
    el.exportJsonBtn.disabled = true;
    return;
  }

  plots.forEach((p) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tab-btn" + (p.id === activePlotId ? " active" : "");
    btn.style.setProperty("--tab-color", plotColor(p));
    btn.textContent = plotName(p);
    btn.draggable = true;
    btn.addEventListener("click", () => selectPlot(p.id));

    // ドラッグ&ドロップで並び替え。名前・色は並び順から計算しているので、
    // 並び替えれば番号も自動でついてくる。
    btn.addEventListener("dragstart", (e) => {
      dragSourcePlotId = p.id;
      e.dataTransfer.effectAllowed = "move";
      btn.classList.add("dragging");
    });
    btn.addEventListener("dragend", () => {
      btn.classList.remove("dragging");
      dragSourcePlotId = null;
    });
    btn.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
    });
    btn.addEventListener("dragenter", (e) => {
      e.preventDefault();
      if (dragSourcePlotId !== p.id) btn.classList.add("drag-over");
    });
    btn.addEventListener("dragleave", () => {
      btn.classList.remove("drag-over");
    });
    btn.addEventListener("drop", (e) => {
      e.preventDefault();
      btn.classList.remove("drag-over");
      if (dragSourcePlotId === null || dragSourcePlotId === p.id) return;
      reorderPlots(dragSourcePlotId, p.id);
    });

    el.tabBar.appendChild(btn);
  });
  el.deletePlotBtn.disabled = false;
  el.exportJsonBtn.disabled = false;
}

function reorderPlots(sourceId, targetId) {
  const fromIdx = plots.findIndex((p) => p.id === sourceId);
  const toIdx = plots.findIndex((p) => p.id === targetId);
  if (fromIdx === -1 || toIdx === -1) return;
  const [moved] = plots.splice(fromIdx, 1);
  plots.splice(toIdx, 0, moved);
  dragSourcePlotId = null;
  renderTabs();
  redrawAll();
}

function selectPlot(id) {
  activePlotId = id;
  const plot = getActivePlot();
  syncFormFromActivePlot();
  syncLockUI();
  renderTabs();
  recenterMap(plot.lat, plot.lng);
  redrawAll();
}

function addPlot(type) {
  const center = map.getCenter();
  const newPlot = createPlot({
    lat: center.lat,
    lng: center.lng,
    type,
  });
  plots.push(newPlot);
  selectPlot(newPlot.id);
  fitPlots([newPlot]);
}

function deletePlot() {
  if (plots.length === 0) return;
  const idx = plots.findIndex((p) => p.id === activePlotId);
  removePlotDrawing(activePlotId);
  plots.splice(idx, 1);

  if (plots.length === 0) {
    activePlotId = null;
    syncFormFromActivePlot();
    renderTabs();
    redrawAll();
    return;
  }

  const nextActive = plots[Math.max(0, idx - 1)];
  activePlotId = nextActive.id;
  syncFormFromActivePlot();
  syncLockUI();
  renderTabs();
  recenterMap(nextActive.lat, nextActive.lng);
  redrawAll();
}

// 入力されたファイル名から使えない文字を除き、指定の拡張子を補う。空なら既定名にする。
function exportFileName(ext) {
  let name = el.exportFileNameInput.value.trim().replace(/[\\/:*?"<>|]/g, "_");
  name = name.replace(/\.json$/i, "");
  return (name || "植林座標") + ext;
}

function downloadFile(content, type, fileName) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// 区画の出力用の点列（番号付き）。ドットは全点（表示上限なし）を植林番号順に、
// 方形は4隅を画面の一覧と同じ順（基準点=1）で返す。
function exportPoints(plot) {
  return plot.type === "dots"
    ? computeDotPositions(plot, Infinity).sort((a, b) => a.number - b.number)
    : computeCorners(plot).map((c, idx) => ({ ...c, number: idx + 1 }));
}

// 現場ナビ（Geo Field Studio）用のJSONを書き出す。
// - corners: ナビの到達順に並べた [経度, 緯度] の配列（ナビ側の corners と同じ形式）
// - params: ドット区画のみ。ナビの POST /calculate にそのまま渡せる値
//   （縦=北方向=行、横=東方向=列。ナビ側も基準点から北へ進み列ごとに折り返す順で、計算結果は一致する）
function exportNaviJson() {
  if (plots.length === 0) return;

  const data = {
    format: "geo-field-studio-plan",
    version: 1,
    exported_at: new Date().toISOString(),
    plots: plots.map((plot) => ({
      name: plotName(plot),
      type: plot.type,
      params: plot.type === "dots"
        ? {
            shape: "tree",
            cp_lat: String(plot.lat),
            cp_lon: String(plot.lng),
            azimuth_mode: "manual",
            manual_azimuth: normalizeAngle(plot.azimuth),
            tree_space_height: plot.rowSpacing,
            tree_space_width: plot.colSpacing,
            tree_height: Math.max(1, Math.round(plot.rows)),
            tree_width: Math.max(1, Math.round(plot.cols)),
          }
        : null,
      // 方形の入力値。読み込み時に4隅から逆算せず、この値をそのまま復元に使う
      // （ナビは params を見るため、params には入れず別項目にしている）
      design: plot.type === "rect"
        ? { width: plot.width, height: plot.height, rotation: normalizeAngle(plot.rotation) }
        : null,
      corners: exportPoints(plot).map((pt) => [pt.lng, pt.lat]),
    })),
  };

  downloadFile(JSON.stringify(data, null, 2), "application/json", exportFileName(".json"));
}

// 浮動小数の計算誤差（99.99999998 など）を丸める
function roundFine(n) {
  return Math.round(n * 1e6) / 1e6;
}

function toLatLngPair(pair) {
  if (!Array.isArray(pair) || pair.length < 2) return null;
  const lng = Number(pair[0]);
  const lat = Number(pair[1]);
  if (!isFinite(lat) || !isFinite(lng)) return null;
  return { lat, lng };
}

// 出力JSONの1区画分から区画データを復元する（exportNaviJson の逆）。
// - ドット: params に配置条件がそのまま入っているので、それを使う
// - 方形: corners（基準点から時計回りの4隅）から縦横・回転角度を逆算する
function plotFromJson(item) {
  if (!item || typeof item !== "object") throw new Error("区画データの形式が不正です");

  if (item.type === "dots") {
    const p = item.params;
    if (!p) throw new Error("ドット区画に params がありません");
    const lat = Number(p.cp_lat);
    const lng = Number(p.cp_lon);
    const values = {
      azimuth: Number(p.manual_azimuth),
      rowSpacing: Number(p.tree_space_height),
      colSpacing: Number(p.tree_space_width),
      rows: Math.round(Number(p.tree_height)),
      cols: Math.round(Number(p.tree_width)),
    };
    if (![lat, lng, ...Object.values(values)].every(isFinite)) {
      throw new Error("ドット区画の params に数値でない値があります");
    }
    if (values.rows < 1 || values.cols < 1 || values.rowSpacing < 0 || values.colSpacing < 0) {
      throw new Error("ドット区画の行数・列数・点間距離が不正です");
    }
    return createPlot({ type: "dots", lat, lng, ...values });
  }

  if (item.type === "rect" || item.type === undefined) {
    const corners = Array.isArray(item.corners) ? item.corners.map(toLatLngPair) : [];
    if (corners.length !== 4 || corners.some((c) => !c)) {
      throw new Error("方形区画の corners は4点の [経度, 緯度] が必要です");
    }
    const [c0, c1, , c3] = corners;

    // 保存された入力値があればそのまま使う
    const dsn = item.design;
    if (dsn && [dsn.width, dsn.height, dsn.rotation].every((v) => isFinite(Number(v)) && v !== null)
        && Number(dsn.width) >= 0 && Number(dsn.height) >= 0) {
      return createPlot({
        type: "rect",
        lat: c0.lat,
        lng: c0.lng,
        width: Number(dsn.width),
        height: Number(dsn.height),
        rotation: Number(dsn.rotation),
      });
    }

    // 古いJSON（design なし）は4隅から逆算する
    const widthSide = inverseGeodesic(c0, c1);
    const heightSide = inverseGeodesic(c0, c3);
    // 横の辺は「北から rotation+90°」方向、縦の辺は「rotation」方向を向いている
    let rotation = 0;
    if (widthSide.distance > 0) rotation = widthSide.azimuth - 90;
    else if (heightSide.distance > 0) rotation = heightSide.azimuth;
    return createPlot({
      type: "rect",
      lat: c0.lat,
      lng: c0.lng,
      width: roundFine(widthSide.distance),
      height: roundFine(heightSide.distance),
      rotation: roundFine(normalizeAngle(rotation)),
    });
  }

  throw new Error(`未対応の区画タイプ: ${item.type}`);
}

function setImportStatus(text, isError = false) {
  el.importStatus.textContent = text;
  el.importStatus.classList.toggle("error", isError);
}

async function importNaviJson(file) {
  try {
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      throw new Error("JSONとして読み込めませんでした");
    }
    if (!data || !Array.isArray(data.plots)) {
      throw new Error("plots が見つかりません（このツールで出力したJSONを選んでください）");
    }

    const imported = [];
    const failures = [];
    data.plots.forEach((item, idx) => {
      try {
        imported.push(plotFromJson(item));
      } catch (error) {
        failures.push(`${(item && item.name) || `${idx + 1}件目`}: ${error.message}`);
      }
    });
    if (imported.length === 0) {
      throw new Error(failures.length ? failures.join(" / ") : "区画が1つもありません");
    }

    // 既存の区画がある場合は、置き換えるか追加するかを選ぶ
    if (plots.length > 0) {
      const replace = window.confirm(
        `${imported.length}件の区画を読み込みます。\n\nOK: 既存の区画を削除して置き換え\nキャンセル: 既存の区画の後ろに追加`
      );
      if (replace) {
        plots.forEach((p) => removePlotDrawing(p.id));
        plots = [];
      }
    }
    plots.push(...imported);

    // 出力時のファイル名を引き継ぐ
    el.exportFileNameInput.value = file.name.replace(/\.json$/i, "");

    selectPlot(imported[0].id);
    fitPlots(imported);

    const message = `${file.name} から${imported.length}件の区画を読み込みました。`;
    setImportStatus(
      failures.length ? `${message}（${failures.length}件はスキップ: ${failures.join(" / ")}）` : message,
      failures.length > 0
    );
  } catch (error) {
    setImportStatus(`読み込み失敗: ${error.message || error}`, true);
  } finally {
    el.importJsonInput.value = "";
  }
}

function wirePlotManagerEvents() {
  el.exportJsonBtn.addEventListener("click", exportNaviJson);
  el.importJsonBtn.addEventListener("click", () => el.importJsonInput.click());
  el.importJsonInput.addEventListener("change", () => {
    const file = el.importJsonInput.files[0];
    if (file) importNaviJson(file);
  });
  el.addRectPlotBtn.addEventListener("click", () => addPlot("rect"));
  el.addDotsPlotBtn.addEventListener("click", () => addPlot("dots"));
  el.deletePlotBtn.addEventListener("click", deletePlot);
}

function removeGeoTiffOverlay() {
  if (geoTiffLayer) {
    map.removeLayer(geoTiffLayer);
    layerControl.removeLayer(geoTiffLayer);
    geoTiffLayer = null;
  }
  el.geoTiffRemoveBtn.hidden = true;
  el.geoTiffStatus.textContent = "未読み込み";
  el.geoTiffStatus.classList.remove("error");
}

async function loadGeoTiff(file) {
  el.geoTiffChooseBtn.disabled = true;
  el.geoTiffStatus.classList.remove("error");
  el.geoTiffStatus.textContent = `読み込み中: ${file.name}`;

  try {
    const georaster = await parseGeoraster(file);
    const nextLayer = new GeoRasterLayer({
      georaster,
      opacity: 1,
      resolution: 256,
      maxZoom: MAX_MAP_ZOOM,
      pixelValuesToColorFn: (values) => {
        const alpha = values[3] ?? 255;
        if (alpha === 0) return "rgba(0, 0, 0, 0)";
        return `rgba(${values[0]}, ${values[1]}, ${values[2]}, ${alpha / 255})`;
      },
    });

    const bounds = nextLayer.getBounds();
    if (!bounds || !bounds.isValid()) {
      throw new Error("GeoTIFFから有効な地理範囲を取得できませんでした。");
    }

    removeGeoTiffOverlay();
    geoTiffLayer = nextLayer;
    layerControl.addOverlay(geoTiffLayer, "GeoTIFF");
    geoTiffLayer.addTo(map);
    map.fitBounds(bounds, { padding: [48, 48] });
    el.geoTiffRemoveBtn.hidden = false;
    el.geoTiffStatus.textContent = file.name;
  } catch (error) {
    el.geoTiffStatus.textContent = `読み込み失敗: ${error.message || error}`;
    el.geoTiffStatus.classList.add("error");
  } finally {
    el.geoTiffChooseBtn.disabled = false;
    el.geoTiffInput.value = "";
  }
}

function wireGeoTiffEvents() {
  el.geoTiffChooseBtn.addEventListener("click", () => el.geoTiffInput.click());
  el.geoTiffInput.addEventListener("change", () => {
    const file = el.geoTiffInput.files[0];
    if (file) loadGeoTiff(file);
  });
  el.geoTiffRemoveBtn.addEventListener("click", removeGeoTiffOverlay);
}

function wireControlEvents() {
  el.latInput.addEventListener("change", () => {
    const plot = getActivePlot();
    const v = parseFloat(el.latInput.value);
    if (!isFinite(v)) {
      el.latInput.value = plot.lat.toFixed(6); // 不正な値は元に戻す
      return;
    }
    plot.lat = v;
    recenterMap(plot.lat, plot.lng);
    redrawAll();
  });
  el.lngInput.addEventListener("change", () => {
    const plot = getActivePlot();
    const v = parseFloat(el.lngInput.value);
    if (!isFinite(v)) {
      el.lngInput.value = plot.lng.toFixed(6); // 不正な値は元に戻す
      return;
    }
    plot.lng = v;
    recenterMap(plot.lat, plot.lng);
    redrawAll();
  });

  el.widthInput.addEventListener("input", () => {
    const plot = getActivePlot();
    const newWidth = parseFloat(el.widthInput.value);
    // 入力途中（空文字など）でNaNになっている間は何もしない。0にフォールバックすると
    // ロック中の値（面積など）が壊れてしまうため。
    if (!isFinite(newWidth) || newWidth < 0) return;

    if (plot.lock === "area") {
      // 面積固定: 横を変えたら縦で面積を帳尻合わせ
      const areaM2 = areaHaOf(plot.width, plot.height) * 10000;
      plot.width = newWidth;
      plot.height = newWidth > 0 ? areaM2 / newWidth : 0;
      el.heightInput.value = round2(plot.height);
    } else {
      plot.width = newWidth;
    }
    el.areaInput.value = round2(areaHaOf(plot.width, plot.height));
    redrawAll();
  });

  el.heightInput.addEventListener("input", () => {
    const plot = getActivePlot();
    const newHeight = parseFloat(el.heightInput.value);
    if (!isFinite(newHeight) || newHeight < 0) return;

    if (plot.lock === "area") {
      // 面積固定: 縦を変えたら横で面積を帳尻合わせ
      const areaM2 = areaHaOf(plot.width, plot.height) * 10000;
      plot.height = newHeight;
      plot.width = newHeight > 0 ? areaM2 / newHeight : 0;
      el.widthInput.value = round2(plot.width);
    } else {
      plot.height = newHeight;
    }
    el.areaInput.value = round2(areaHaOf(plot.width, plot.height));
    redrawAll();
  });

  el.areaInput.addEventListener("input", () => {
    const plot = getActivePlot();
    const newAreaHa = parseFloat(el.areaInput.value);
    if (!isFinite(newAreaHa) || newAreaHa < 0) return;
    const newAreaM2 = newAreaHa * 10000;

    if (plot.lock === "width") {
      // 横固定: 面積を変えたら縦だけ変わる
      plot.height = plot.width > 0 ? newAreaM2 / plot.width : 0;
      el.heightInput.value = round2(plot.height);
    } else if (plot.lock === "height") {
      // 縦固定: 面積を変えたら横だけ変わる
      plot.width = plot.height > 0 ? newAreaM2 / plot.height : 0;
      el.widthInput.value = round2(plot.width);
    } else {
      // 固定なし: 現在の縦横比を保ったまま両方変える
      const ratio = plot.height > 0 ? plot.width / plot.height : 1;
      const newHeight = Math.sqrt(newAreaM2 / ratio);
      const newWidth = ratio * newHeight;
      plot.width = newWidth;
      plot.height = newHeight;
      el.widthInput.value = round2(plot.width);
      el.heightInput.value = round2(plot.height);
    }
    redrawAll();
  });

  el.rotationInput.addEventListener("input", () => {
    const plot = getActivePlot();
    const v = parseFloat(el.rotationInput.value);
    if (!isFinite(v)) return; // 入力途中は何もしない
    plot.rotation = v;
    redrawAll();
  });

  el.colSpacingInput.addEventListener("input", () => {
    const plot = getActivePlot();
    const v = parseFloat(el.colSpacingInput.value);
    if (!isFinite(v) || v < 0) return;
    plot.colSpacing = v;
    redrawAll();
  });

  el.rowSpacingInput.addEventListener("input", () => {
    const plot = getActivePlot();
    const v = parseFloat(el.rowSpacingInput.value);
    if (!isFinite(v) || v < 0) return;
    plot.rowSpacing = v;
    redrawAll();
  });

  el.colsInput.addEventListener("input", () => {
    const plot = getActivePlot();
    const v = parseFloat(el.colsInput.value);
    if (!isFinite(v) || v < 1) return;
    plot.cols = v;
    redrawAll();
  });

  el.rowsInput.addEventListener("input", () => {
    const plot = getActivePlot();
    const v = parseFloat(el.rowsInput.value);
    if (!isFinite(v) || v < 1) return;
    plot.rows = v;
    redrawAll();
  });

  el.azimuthInput.addEventListener("input", () => {
    const plot = getActivePlot();
    const v = parseFloat(el.azimuthInput.value);
    if (!isFinite(v)) return;
    plot.azimuth = v;
    redrawAll();
  });

  el.lockBtns.forEach((btn) => {
    btn.addEventListener("click", () => setLock(btn.dataset.field));
  });
}

function initMap() {
  const initialPlot = getActivePlot();
  map = L.map("map", { maxZoom: MAX_MAP_ZOOM }).setView(
    initialPlot ? [initialPlot.lat, initialPlot.lng] : [DEFAULT_LAT, DEFAULT_LNG],
    16
  );
  const standardMap = L.tileLayer("https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png", {
    maxNativeZoom: 18,
    maxZoom: MAX_MAP_ZOOM,
    attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">地理院タイル</a>',
  }).addTo(map);

  const lowZoomPhoto = L.tileLayer(
    "https://cyberjapandata.gsi.go.jp/xyz/lndst/{z}/{x}/{y}.png",
    {
      minZoom: 9,
      maxNativeZoom: 13,
      maxZoom: MAX_MAP_ZOOM,
      attribution: '低ズーム画像: Landsat 8（GSI・TSIC・GEO Grid/AIST、USGS）、海底地形: GEBCO',
    }
  );
  const aerialPhoto = L.tileLayer(
    "https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg",
    {
      minZoom: 14,
      maxNativeZoom: 18,
      maxZoom: MAX_MAP_ZOOM,
      attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">地理院タイル（全国最新写真）</a>',
    }
  );
  const aerialPhotoLayer = L.layerGroup([lowZoomPhoto, aerialPhoto]);
  const hillshade = L.tileLayer(
    "https://cyberjapandata.gsi.go.jp/xyz/hillshademap/{z}/{x}/{y}.png",
    {
      maxNativeZoom: 16,
      maxZoom: MAX_MAP_ZOOM,
      opacity: 0.55,
      attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">地理院タイル（陰影起伏図）</a>',
    }
  );
  layerControl = L.control.layers(
    {
      "標準地図": standardMap,
      "航空写真": aerialPhotoLayer,
    },
    { "陰影起伏図": hillshade },
    { position: "topright", collapsed: false }
  ).addTo(map);

  map.on("tileerror", () => {
    el.mapError.textContent = "地理院タイルを読み込めません。ネットワーク接続を確認してください。";
  });

  el.controls.hidden = false;
  renderTabs();
  syncFormFromActivePlot();
  syncLockUI();
  wireControlEvents();
  wirePlotManagerEvents();
  wireGeoTiffEvents();
  redrawAll();
  fitAllPlots();
}

window.addEventListener("DOMContentLoaded", () => {
  initMap();
});
