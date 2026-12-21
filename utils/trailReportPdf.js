/*
  utils/trailReportPdf.js — a vehicle movement report for one pickup.

  Renders the live-tracking trail (works for 'gps', 'weblink' or 'link'+gps
  points) as a client-ready PDF: a header, a meta block (pickup, client,
  vehicle, driver, window, distance), a self-contained SVG route sketch (the
  points plotted in a bounding box — no external map tiles, so nothing leaks and
  it works offline), and a timeline table of every stored point.

  Same @react-pdf/renderer stack as the payslip / certificates.
*/
const React = require("react");
const {
    Document, Page, View, Text, StyleSheet, Svg, Polyline, Circle, renderToBuffer,
} = require("@react-pdf/renderer");

const e = React.createElement;

const INK = "#10261d";
const MUTED = "#5c6b64";
const LINE = "#e2e8f0";
const BRAND = "#1e9e50";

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
    mapBox: { borderWidth: 1, borderColor: LINE, borderRadius: 6, padding: 6, marginBottom: 16, backgroundColor: "#f6fbf8" },
    row: { flexDirection: "row", borderBottomWidth: 1, borderBottomColor: LINE, paddingVertical: 3.5 },
    th: { fontSize: 8, fontFamily: "Helvetica-Bold", color: MUTED, textTransform: "uppercase" },
    cell: { fontSize: 8.5 },
    cIdx: { width: "8%" }, cTime: { width: "34%" }, cLat: { width: "22%" }, cLng: { width: "22%" }, cAcc: { width: "14%" },
    footer: { position: "absolute", bottom: 24, left: 40, right: 40, fontSize: 7.5, color: MUTED, textAlign: "center" },
    empty: { fontSize: 11, color: MUTED, marginTop: 20, textAlign: "center" },
});

// Plot the points into a fixed-size SVG box (lat up, lng right), normalised to
// the bounding box with a margin. Returns a Polyline + start/end dots.
const RouteSketch = ({ points }) => {
    const W = 515, H = 220, PAD = 14;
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

const TrailDocument = ({ pickup, points, company }) => {
    const n = points.length;
    const first = n ? points[0] : null;
    const last = n ? points[n - 1] : null;
    let meters = 0;
    for (let i = 1; i < n; i++) meters += distM(points[i - 1], points[i]);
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
                e(Meta, { label: "Mode", value: pickup.tracking && pickup.tracking.mode }),
            ),

            n === 0
                ? e(Text, { style: styles.empty }, "No location points were recorded for this pickup.")
                : e(View, null,
                    e(Text, { style: styles.sectionTitle }, "Route (start green · end red)"),
                    e(View, { style: styles.mapBox }, e(RouteSketch, { points })),
                    e(Text, { style: styles.sectionTitle }, "Timeline"),
                    e(View, { style: styles.row },
                        e(Text, { style: [styles.th, styles.cIdx] }, "#"),
                        e(Text, { style: [styles.th, styles.cTime] }, "Time"),
                        e(Text, { style: [styles.th, styles.cLat] }, "Latitude"),
                        e(Text, { style: [styles.th, styles.cLng] }, "Longitude"),
                        e(Text, { style: [styles.th, styles.cAcc] }, "± m"),
                    ),
                    ...points.map((p, i) =>
                        e(View, { style: styles.row, key: i, wrap: false },
                            e(Text, { style: [styles.cell, styles.cIdx] }, String(i + 1)),
                            e(Text, { style: [styles.cell, styles.cTime] }, fmtTime(p.at)),
                            e(Text, { style: [styles.cell, styles.cLat] }, Number(p.lat).toFixed(6)),
                            e(Text, { style: [styles.cell, styles.cLng] }, Number(p.lng).toFixed(6)),
                            e(Text, { style: [styles.cell, styles.cAcc] }, p.acc != null ? String(Math.round(p.acc)) : "—"),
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
 * @returns {Promise<Buffer>}
 */
const renderTrailReportPdf = async (pickup, points = [], options = {}) =>
    renderToBuffer(e(TrailDocument, { pickup, points, company: options.company || "ReSrishti" }));

module.exports = { renderTrailReportPdf, distM };
