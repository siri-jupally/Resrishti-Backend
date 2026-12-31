/*
  utils/trailReportPdf.js — a vehicle movement report for one pickup.

  Renders the live-tracking trail (works for 'gps', 'weblink' or 'link'+gps
  points) as a client-ready PDF: a header, a meta block (pickup, client,
  vehicle, driver, window, distance), the route drawn on a real street map, and
  a timeline table of every stored point.

  The map is built from OpenStreetMap raster tiles (the same free, key-less
  source the app already uses for its in-browser Leaflet trail view). Tiles are
  fetched server-side, embedded as data URIs and positioned under an SVG route
  overlay. If the tiles can't be fetched (offline / network blocked), it falls
  back to a self-contained SVG route sketch so the report always renders.

  Same @react-pdf/renderer stack as the payslip / certificates.
*/
const React = require("react");
const {
    Document, Page, View, Text, Image, StyleSheet, Svg, Polyline, Circle, renderToBuffer,
} = require("@react-pdf/renderer");

const e = React.createElement;

const INK = "#10261d";
const MUTED = "#5c6b64";
const LINE = "#e2e8f0";
const BRAND = "#1e9e50";

const TILE = 256;
const MAP_W = 500;         // map canvas width  (fits inside the A4 content box)
const MAP_H = 300;         // map canvas height
const OSM_UA = "ReSrishti-Trail/1.0 (+https://resrishti.com)"; // OSM tile-policy UA

// Metres between two points (haversine).
const distM = (a, b) => {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const s =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
};

const fmtTime = (d) => {
    try {
        return new Date(d).toLocaleString("en-IN", {
            day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true,
        });
    } catch { return new Date(d).toISOString(); }
};

const fmtDuration = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h}h ${m}m` : `${m}m`;
};

// How this pickup's location was captured, in plain words.
//   gps     — staff opened the guided field app (phone GPS), pickup-scoped
//   weblink — a freelance driver opened a tokenized live web link (no app)
//   link    — an agent pasted an external live-location URL (e.g. Google Maps)
const TRACKING_LABELS = {
    gps: "Staff phone (field app)",
    weblink: "Driver live link",
    link: "Shared live-location link",
};
const trackingLabel = (mode) => TRACKING_LABELS[mode] || "No live tracking used";

// ---- Web Mercator (world pixels at a given zoom) -------------------------
const lngToPx = (lng, z) => ((lng + 180) / 360) * TILE * 2 ** z;
const latToPx = (lat, z) => {
    const s = Math.sin((lat * Math.PI) / 180);
    const clamped = Math.min(Math.max(s, -0.9999), 0.9999);
    return (0.5 - Math.log((1 + clamped) / (1 - clamped)) / (4 * Math.PI)) * TILE * 2 ** z;
};

// Largest zoom (<=18) at which the padded bounding box still fits the canvas.
const pickZoom = (minLat, maxLat, minLng, maxLng) => {
    for (let z = 18; z >= 2; z--) {
        const w = lngToPx(maxLng, z) - lngToPx(minLng, z);
        const h = latToPx(minLat, z) - latToPx(maxLat, z); // south (minLat) => larger y
        if (w <= MAP_W * 0.82 && h <= MAP_H * 0.82) return z;
    }
    return 2;
};

// Fetch one OSM tile and return it as a PNG data URI (or null on failure).
async function fetchTile(z, x, y) {
    const url = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
    try {
        const res = await fetch(url, {
            headers: { "User-Agent": OSM_UA, Accept: "image/png" },
            signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) return null;
        return `data:image/png;base64,${buf.toString("base64")}`;
    } catch {
        return null;
    }
}

/*
  Build a static street-map backdrop covering all points. Returns
  { z, left, top, tiles:[{x,y,src}], project(lat,lng) } or null if no tiles
  could be fetched (caller then falls back to the SVG sketch).
*/
async function buildStaticMap(points) {
    const lats = points.map((p) => Number(p.lat)).filter(Number.isFinite);
    const lngs = points.map((p) => Number(p.lng)).filter(Number.isFinite);
    if (!lats.length || !lngs.length) return null;

    const minLat = Math.min(...lats), maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
    const z = pickZoom(minLat, maxLat, minLng, maxLng);

    const centerPxX = (lngToPx(minLng, z) + lngToPx(maxLng, z)) / 2;
    const centerPxY = (latToPx(minLat, z) + latToPx(maxLat, z)) / 2;
    const left = centerPxX - MAP_W / 2;
    const top = centerPxY - MAP_H / 2;

    const maxIdx = 2 ** z - 1;
    const clamp = (v) => Math.min(Math.max(v, 0), maxIdx);
    const xStart = clamp(Math.floor(left / TILE));
    const xEnd = clamp(Math.floor((left + MAP_W) / TILE));
    const yStart = clamp(Math.floor(top / TILE));
    const yEnd = clamp(Math.floor((top + MAP_H) / TILE));

    const jobs = [];
    for (let x = xStart; x <= xEnd; x++) {
        for (let y = yStart; y <= yEnd; y++) {
            jobs.push(fetchTile(z, x, y).then((src) => ({ x, y, src })));
        }
    }
    const results = await Promise.all(jobs);
    const tiles = results.filter((t) => t.src);
    if (!tiles.length) return null; // total network failure -> sketch fallback

    const project = (lat, lng) => ({
        x: lngToPx(Number(lng), z) - left,
        y: latToPx(Number(lat), z) - top,
    });
    return { z, left, top, tiles, project };
}

// ---- Map-matching: snap the raw GPS trace onto roads -----------------------
const OSRM_BASE = process.env.OSRM_URL || "https://router.project-osrm.org";

// Keep at most `max` points (OSRM /match caps at 100), always keeping ends.
const downsample = (pts, max) => {
    if (pts.length <= max) return pts;
    const step = (pts.length - 1) / (max - 1);
    const out = [];
    for (let i = 0; i < max; i++) out.push(pts[Math.round(i * step)]);
    return out;
};

const cleanPts = (points) =>
    downsample(points.filter((p) => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))), 100);
const geoToLine = (coordsArr) =>
    Array.isArray(coordsArr) ? coordsArr.map((c) => ({ lat: c[1], lng: c[0] })) : [];

// OSRM map-matching (/match) — best for DENSE traces (points a few seconds
// apart). Snaps the GPS trace to the exact roads driven. Returns
// { line, distanceM } or null (e.g. NoMatch when points are too far apart).
async function osrmMatch(pts) {
    const coords = pts.map((p) => `${Number(p.lng)},${Number(p.lat)}`).join(";");
    const radiuses = pts.map((p) => Math.min(Math.max(Math.round(Number(p.acc) || 25), 20), 50)).join(";");
    const url = `${OSRM_BASE}/match/v1/driving/${coords}?geometries=geojson&overview=full&tidy=true&radiuses=${radiuses}`;
    try {
        const res = await fetch(url, { headers: { "User-Agent": OSM_UA }, signal: AbortSignal.timeout(8000) });
        if (!res.ok) return null;
        const data = await res.json();
        if (data.code !== "Ok" || !Array.isArray(data.matchings) || !data.matchings.length) return null;
        const line = [];
        let distanceM = 0;
        for (const m of data.matchings) {
            distanceM += Number(m.distance) || 0;
            line.push(...geoToLine(m.geometry && m.geometry.coordinates));
        }
        return line.length >= 2 ? { line, distanceM } : null;
    } catch { return null; }
}

// Drop near-duplicate points (GPS jitter when the vehicle idles) so routing
// doesn't loop back on itself visiting each clustered ping. Always keeps ends.
const thinByGap = (pts, minGapM) => {
    if (pts.length <= 2) return pts;
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
        if (distM(out[out.length - 1], pts[i]) >= minGapM) out.push(pts[i]);
    }
    out.push(pts[pts.length - 1]);
    return out;
};

// OSRM routing (/route) THROUGH the waypoints in order — best for SPARSE
// traces (points far apart, like a web-link ping every couple of minutes).
// Draws the road route between consecutive points. Returns { line, distanceM }.
// `continue_straight=true` forbids U-turns at waypoints, which otherwise make
// the line double back on itself near clustered/noisy pings.
async function osrmRoute(pts) {
    const coords = pts.map((p) => `${Number(p.lng)},${Number(p.lat)}`).join(";");
    const url = `${OSRM_BASE}/route/v1/driving/${coords}?overview=full&geometries=geojson&continue_straight=true`;
    try {
        const res = await fetch(url, { headers: { "User-Agent": OSM_UA }, signal: AbortSignal.timeout(8000) });
        if (!res.ok) return null;
        const data = await res.json();
        if (data.code !== "Ok" || !Array.isArray(data.routes) || !data.routes.length) return null;
        const route = data.routes[0];
        const line = geoToLine(route.geometry && route.geometry.coordinates);
        return line.length >= 2 ? { line, distanceM: Number(route.distance) || 0 } : null;
    } catch { return null; }
}

/*
  Make the drawn route follow roads instead of cutting straight between points.
  Tries map-matching first (accurate on dense traces); if that fails — which it
  does on sparse traces, the common case here — falls back to routing through
  the waypoints along roads. Returns { line:[{lat,lng}], distanceM, method } or
  null (caller then draws the raw straight-line trace). Keyless against the
  public OSRM server by default; set OSRM_URL to a self-hosted instance.
*/
async function matchToRoads(points, { preferRoute = false } = {}) {
    const pts = cleanPts(points);
    if (pts.length < 2) return null;
    // Map-matching is for dense live traces. Photo stops are intentional
    // waypoints (depot → client → facility), so route THROUGH them instead,
    // which visits every stop rather than dropping far-apart ones.
    if (!preferRoute) {
        const matched = await osrmMatch(pts);
        if (matched) return { ...matched, method: "match" };
    }
    // Thin out jitter clusters before routing so the line doesn't loop.
    const routed = await osrmRoute(thinByGap(pts, 150));
    if (routed) return { ...routed, method: "route" };
    if (preferRoute) {
        const matched = await osrmMatch(pts);
        if (matched) return { ...matched, method: "match" };
    }
    return null;
}

const styles = StyleSheet.create({
    page: { paddingTop: 36, paddingBottom: 44, paddingHorizontal: 40, fontSize: 9.5, color: INK, fontFamily: "Helvetica" },
    header: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", borderBottomWidth: 2, borderBottomColor: BRAND, paddingBottom: 8, marginBottom: 14 },
    title: { fontSize: 16, fontFamily: "Helvetica-Bold", color: INK },
    sub: { fontSize: 9, color: MUTED, marginTop: 2 },
    brand: { fontSize: 12, fontFamily: "Helvetica-Bold", color: BRAND },
    metaGrid: { flexDirection: "row", flexWrap: "wrap", marginBottom: 14 },
    metaCell: { width: "33.33%", marginBottom: 8, paddingRight: 8 },
    metaLabel: { fontSize: 7.5, color: MUTED, textTransform: "uppercase", letterSpacing: 0.4 },
    metaValue: { fontSize: 10.5, color: INK, marginTop: 1, fontFamily: "Helvetica-Bold" },
    sectionTitle: { fontSize: 11, fontFamily: "Helvetica-Bold", color: INK, marginBottom: 6 },
    mapBox: { borderWidth: 1, borderColor: LINE, borderRadius: 6, overflow: "hidden", marginBottom: 4, backgroundColor: "#eef3f1" },
    mapCanvas: { width: MAP_W, height: MAP_H, position: "relative", overflow: "hidden" },
    tile: { position: "absolute", width: TILE, height: TILE },
    mapOverlay: { position: "absolute", top: 0, left: 0 },
    attrib: { fontSize: 6.5, color: MUTED, textAlign: "right", marginBottom: 16, marginTop: 2 },
    sketchBox: { borderWidth: 1, borderColor: LINE, borderRadius: 6, padding: 6, marginBottom: 16, backgroundColor: "#f6fbf8" },
    row: { flexDirection: "row", borderBottomWidth: 1, borderBottomColor: LINE, paddingVertical: 3.5 },
    th: { fontSize: 8, fontFamily: "Helvetica-Bold", color: MUTED, textTransform: "uppercase" },
    cell: { fontSize: 8.5 },
    cIdx: { width: "8%" }, cTime: { width: "30%" }, cLat: { width: "21%" }, cLng: { width: "21%" }, cAcc: { width: "20%" },
    footer: { position: "absolute", bottom: 24, left: 40, right: 40, fontSize: 7.5, color: MUTED, textAlign: "center" },
    empty: { fontSize: 11, color: MUTED, marginTop: 20, textAlign: "center" },
});

// Real street map: OSM tiles with the (road-matched) route + start/end markers.
const MapView = ({ line, map }) => {
    const proj = line.map((p) => map.project(p.lat, p.lng));
    const pts = proj.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const first = proj[0], last = proj[proj.length - 1];
    return e(View, { style: styles.mapCanvas },
        ...map.tiles.map((t, i) =>
            e(Image, {
                key: `t${i}`,
                src: t.src,
                style: [styles.tile, { left: t.x * TILE - map.left, top: t.y * TILE - map.top }],
            })
        ),
        e(Svg, { style: styles.mapOverlay, width: MAP_W, height: MAP_H, viewBox: `0 0 ${MAP_W} ${MAP_H}` },
            line.length > 1 && e(Polyline, { points: pts, stroke: "#1340c4", strokeWidth: 3.2, fill: "none" }),
            line.length > 1 && e(Polyline, { points: pts, stroke: "#5b8def", strokeWidth: 1.4, fill: "none" }),
            first && e(Circle, { cx: first.x, cy: first.y, r: 5.5, fill: "#0f7a3c", stroke: "#fff", strokeWidth: 1.6 }),
            last && e(Circle, { cx: last.x, cy: last.y, r: 5.5, fill: "#c93a3a", stroke: "#fff", strokeWidth: 1.6 }),
        ),
    );
};

// Fallback: plot the points into a fixed-size SVG box (lat up, lng right).
const RouteSketch = ({ points }) => {
    const W = 500, H = 300, PAD = 14;
    const lats = points.map((p) => p.lat), lngs = points.map((p) => p.lng);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
    const spanLat = maxLat - minLat || 1e-6, spanLng = maxLng - minLng || 1e-6;
    const x = (lng) => PAD + ((lng - minLng) / spanLng) * (W - 2 * PAD);
    const y = (lat) => H - PAD - ((lat - minLat) / spanLat) * (H - 2 * PAD); // flip: north up
    const pts = points.map((p) => `${x(p.lng).toFixed(1)},${y(p.lat).toFixed(1)}`).join(" ");
    const first = points[0], last = points[points.length - 1];
    return e(Svg, { width: W, height: H, viewBox: `0 0 ${W} ${H}` },
        e(Polyline, { points: pts, stroke: BRAND, strokeWidth: 2, fill: "none" }),
        first && e(Circle, { cx: x(first.lng), cy: y(first.lat), r: 4, fill: "#0f7a3c" }),
        last && e(Circle, { cx: x(last.lng), cy: y(last.lat), r: 4, fill: "#c93a3a" }),
    );
};

const Meta = ({ label, value }) =>
    e(View, { style: styles.metaCell },
        e(Text, { style: styles.metaLabel }, label),
        e(Text, { style: styles.metaValue }, value || "—"),
    );

const TrailDocument = ({ pickup, points, line, company, map, matchedDistanceM, matchMethod, source }) => {
    const fromPhotos = source === "photos";
    const showStage = points.some((p) => p.status);
    const roadNote = matchMethod === "match"
        ? " · route snapped to roads (OSRM)"
        : matchMethod === "route"
            ? " · route drawn along roads (OSRM)"
            : "";
    const attribution = "Map data © OpenStreetMap contributors" + roadNote
        + (fromPhotos ? " · reconstructed from field photos" : "");
    const n = points.length;
    const first = n ? points[0] : null;
    const last = n ? points[n - 1] : null;
    const drawn = line && line.length ? line : points;
    // Prefer the road-matched distance (follows the road) over the straight-line
    // sum of the raw points, which underestimates.
    let meters = matchedDistanceM;
    if (meters == null) {
        meters = 0;
        for (let i = 1; i < n; i++) meters += distM(points[i - 1], points[i]);
    }
    const km = (meters / 1000).toFixed(2);
    const duration = first && last ? fmtDuration(new Date(last.at) - new Date(first.at)) : "—";

    return e(Document, null,
        e(Page, { size: "A4", style: styles.page, wrap: true },
            e(View, { style: styles.header },
                e(View, null,
                    e(Text, { style: styles.title }, "Vehicle Movement Report"),
                    e(Text, { style: styles.sub }, `Pickup ${pickup.pickupID || ""}`),
                ),
                e(Text, { style: styles.brand }, company || "ReSrishti"),
            ),

            e(View, { style: styles.metaGrid },
                e(Meta, { label: "Client", value: pickup.clientNameSnapshot }),
                e(Meta, { label: "Site", value: pickup.siteNameSnapshot }),
                e(Meta, { label: "Status", value: pickup.status }),
                e(Meta, { label: "Vehicle", value: pickup.vehicleNumber }),
                e(Meta, { label: "Driver", value: pickup.driver && pickup.driver.name }),
                e(Meta, { label: "Driver phone", value: pickup.driver && pickup.driver.phone }),
                e(Meta, { label: "Points", value: String(n) }),
                e(Meta, { label: "Distance", value: `${km} km` }),
                e(Meta, { label: "Duration", value: duration }),
                e(Meta, { label: "First seen", value: first ? fmtTime(first.at) : "—" }),
                e(Meta, { label: "Last seen", value: last ? fmtTime(last.at) : "—" }),
                e(Meta, { label: "Tracking", value: fromPhotos ? "Field photos (reconstructed)" : trackingLabel(pickup.tracking && pickup.tracking.mode) }),
            ),

            n === 0
                ? e(Text, { style: styles.empty },
                    (pickup.tracking && pickup.tracking.mode)
                        ? "No location points were recorded for this pickup."
                        : "No live tracking was used for this pickup — there is no route to show.")
                : e(View, null,
                    e(Text, { style: styles.sectionTitle }, "Route (start green · end red)"),
                    map
                        ? e(View, null,
                            e(View, { style: styles.mapBox }, e(MapView, { line: drawn, map })),
                            e(Text, { style: styles.attrib }, attribution),
                        )
                        : e(View, { style: styles.sketchBox }, e(RouteSketch, { points: drawn })),
                    e(Text, { style: styles.sectionTitle }, "Timeline"),
                    e(View, { style: styles.row },
                        e(Text, { style: [styles.th, styles.cIdx] }, "#"),
                        e(Text, { style: [styles.th, styles.cTime] }, "Time"),
                        e(Text, { style: [styles.th, styles.cLat] }, "Latitude"),
                        e(Text, { style: [styles.th, styles.cLng] }, "Longitude"),
                        e(Text, { style: [styles.th, styles.cAcc] }, showStage ? "Stage" : "± m"),
                    ),
                    ...points.map((p, i) =>
                        e(View, { style: styles.row, key: i, wrap: false },
                            e(Text, { style: [styles.cell, styles.cIdx] }, String(i + 1)),
                            e(Text, { style: [styles.cell, styles.cTime] }, fmtTime(p.at)),
                            e(Text, { style: [styles.cell, styles.cLat] }, Number(p.lat).toFixed(6)),
                            e(Text, { style: [styles.cell, styles.cLng] }, Number(p.lng).toFixed(6)),
                            e(Text, { style: [styles.cell, styles.cAcc] }, showStage ? (p.status || "—") : (p.acc != null ? String(Math.round(p.acc)) : "—")),
                        )
                    ),
                ),

            e(Text, { style: styles.footer, fixed: true },
                "Computer-generated movement report. Location is approximate and reflects the device that shared it."),
        )
    );
};

/**
 * @param {Object} pickup  Pickup doc/object (needs pickupID, client/site snapshots, vehicleNumber, driver, status, tracking.mode)
 * @param {Array}  points  [{ lat, lng, acc?, at }]
 * @param {Object} options { company?, map?, match? } — map:false skips tiles (SVG sketch), match:false skips road-matching
 * @returns {Promise<Buffer>}
 */
const renderTrailReportPdf = async (pickup, points = [], options = {}) => {
    // Snap the trace onto roads so the drawn route follows the road rather than
    // cutting straight between points. Falls back to the raw trace on failure.
    let line = points;
    let matchedDistanceM = null;
    let matchMethod = null;
    if (points.length >= 2 && options.match !== false) {
        try {
            const m = await matchToRoads(points, { preferRoute: options.source === "photos" });
            if (m && m.line.length >= 2) {
                line = m.line;
                matchMethod = m.method;
                // Trust the road distance only for map-matching (follows the
                // actual path). Routing through sparse waypoints can detour and
                // inflate it, so there we keep the straight-line estimate.
                matchedDistanceM = m.method === "match" ? m.distanceM : null;
            }
        } catch { /* keep the raw trace */ }
    }

    // Frame the map on whatever route we'll draw (road-following or raw).
    let map = null;
    if (line.length && options.map !== false) {
        try { map = await buildStaticMap(line); } catch { map = null; }
    }
    return renderToBuffer(e(TrailDocument, {
        pickup, points, line, matchedDistanceM, matchMethod, source: options.source || "live",
        company: options.company || "ReSrishti", map,
    }));
};

module.exports = { renderTrailReportPdf, distM, buildStaticMap, matchToRoads };
