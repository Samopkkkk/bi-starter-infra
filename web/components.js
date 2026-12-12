const svgNS = "http://www.w3.org/2000/svg";
export function element(tag, text) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  return e;
}
export function number(value) {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}
export function clock(text, setting) {
  if (setting === "24h") return text;
  return text.replace(
    /T(\d\d):(\d\d)/,
    (_, hour, min) =>
      " " + (+hour % 12 || 12) + ":" + min + (+hour < 12 ? " AM" : " PM"),
  );
}
export function table(node, headings, rows) {
  node.replaceChildren();
  const header = node.createTHead().insertRow();
  for (const heading of headings) header.append(element("th", heading));
  const body = node.createTBody();
  for (const items of rows) {
    const row = body.insertRow();
    for (const item of items) {
      const cell = row.insertCell();
      if (item instanceof Node) cell.append(item);
      else cell.textContent = item ?? "";
    }
  }
}
export function stat(label, value, unit) {
  const card = element("article");
  card.append(
    element("span", label),
    element("strong", number(value)),
    element("small", unit),
  );
  return card;
}
function svg(tag, attrs) {
  const e = document.createElementNS(svgNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}
// Calendar slots preserve gaps even if no group reported a particular day.
// For hourly labels, include the offset so the repeated local hour stays distinct.
export function trendSlot(period, grain) {
  if (grain !== "hour") return Date.parse(period) / (grain === "week" ? 604800000 : 86400000);
  const [stamp, offset] = period.split(" GMT");
  const [, sign, hours, minutes] = /^([+-])(\d{1,2})(?::(\d\d))?$/.exec(offset) ?? [];
  const shift = (sign === "-" ? -1 : 1) * (Number(hours ?? 0) + Number(minutes ?? 0) / 60);
  return Date.parse(stamp + "Z") / 3600000 - shift;
}

export function chart(report, setting) {
  const rows = report.rows;
  const chart = element("figure");
  if (!rows.some((r) => r.value != null)) return chart;
  if (report.grain === "entity") {
    const top = rows
      .filter((r) => r.value != null)
      .sort((a, b) => b.value - a.value)
      .slice(0, 12);
    const max = Math.max(...top.map((r) => Math.abs(r.value))) || 1;
    const signed = top.some((r) => r.value < 0);
    const zero = signed ? 50 : 0;
    for (const row of top) {
      const line = element("div");
      line.className = "rank";
      const bar = svg("svg", {
        viewBox: "0 0 100 10",
        preserveAspectRatio: "none",
        "aria-hidden": "true",
      });
      const width = Math.abs(row.value) / max * (signed ? 50 : 100);
      bar.append(svg("rect", { x: 0, y: 1, width: 100, height: 8, fill: "var(--bg)" }));
      bar.append(svg("rect", {
        x: row.value < 0 ? zero - width : zero,
        y: 1, width, height: 8,
        fill: row.value < 0 ? "var(--chart-1)" : "var(--brand-color)",
      }));
      if (signed) bar.append(svg("line", {
        x1: zero, x2: zero, y1: 0, y2: 10,
        stroke: "var(--text-muted)", "stroke-width": 0.3,
      }));
      line.append(element("span", row.entity), bar, element("b", number(row.value)));
      chart.append(line);
    }
    if (rows.length > top.length)
      chart.append(element("figcaption", "Top " + top.length + " of " + rows.length + " groups"));
    return chart;
  }
  const labels = [...new Set(rows.map((r) => r.period))];
  const values = rows.filter((r) => r.value != null).map((r) => r.value);
  const low = values.reduce((min, v) => Math.min(min, v), 0),
    high = values.reduce((max, v) => Math.max(max, v), 1);
  const palette = [
    "var(--brand-color)",
    "var(--chart-1)",
    "var(--chart-2)",
    "var(--chart-4)",
    "var(--chart-5)",
    "#8d4c70",
  ];
  const plot = svg("svg", {
    viewBox: "0 0 800 160",
    role: "img",
    "aria-label": report.title + " by " + report.grain,
  });
  const positions = new Map(labels.map((p) => [p, trendSlot(p, report.grain)]));
  const byTime = (a, b) => positions.get(a) - positions.get(b);
  labels.sort(byTime);
  const first = positions.get(labels[0]), last = positions.get(labels.at(-1));
  const series = new Map();
  for (const row of rows) {
    if (!series.has(row.entity)) series.set(row.entity, []);
    series.get(row.entity).push(row);
  }
  const legend = element("figcaption");
  let index = 0;
  for (const [entity, points] of series) {
    const color = palette[index++ % palette.length];
    let path = "";
    let previous = -Infinity;
    if (report.grain === "hour") points.sort((a, b) => byTime(a.period, b.period));
    for (const row of points) {
      if (row.value == null) continue;
      const period = row.period;
      const slot = positions.get(period);
      const x = last === first ? 400 : 15 + 770 * (slot - first) / (last - first);
      const y = 145 - (135 * (row.value - low)) / (high - low);
      path += (slot === previous + 1 ? " L" : " M") + x + " " + y;
      previous = slot;
      const point = svg("circle", { cx: x, cy: y, r: 3.3, fill: color });
      const title = svg("title", {});
      title.textContent = [
        entity,
        clock(period, setting),
        number(row.value),
        report.unit,
      ].join(" · ");
      point.append(title);
      plot.append(point);
    }
    plot.prepend(
      svg("path", {
        d: path,
        stroke: color,
        fill: "none",
        "stroke-width": 2.5,
      }),
    );
    const label = element("span", entity);
    label.style.color = color;
    legend.append(label);
  }
  const axis = element("div");
  axis.className = "axis";
  axis.append(
    element("small", clock(labels[0], setting)),
    element("small", clock(labels.at(-1), setting)),
  );
  chart.append(plot, axis, legend);
  return chart;
}
