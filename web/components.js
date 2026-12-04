const svgNS = "http://www.w3.org/2000/svg";
export function element(tag, text) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  return e;
}
export function number(value) {
  return (value ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 });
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
export function chart(report, setting) {
  const rows = report.rows;
  const chart = element("figure");
  if (!rows.some((r) => r.value != null)) return chart;
  if (report.grain === "entity") {
    const top = rows
      .filter((r) => r.value != null)
      .sort((a, b) => b.value - a.value)
      .slice(0, 12);
    const max = Math.max(...top.map((r) => Math.abs(r.value)), 1);
    for (const row of top) {
      const line = element("div");
      line.className = "rank";
      const meter = element("meter");
      meter.max = max;
      meter.value = Math.abs(row.value);
      line.append(
        element("span", [row.entity, row.period].filter(Boolean).join(" · ")),
        meter,
        element("b", number(row.value)),
      );
      chart.append(line);
    }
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
  const positions = new Map(
    labels.map((p, i) => [p, 15 + (770 * i) / Math.max(1, labels.length - 1)]),
  );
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
    const pointMap = new Map(points.map((p) => [p.period, p]));
    let connected = false;
    for (const period of labels) {
      const row = pointMap.get(period);
      if (row?.value == null) {
        connected = false;
        continue;
      }
      const x = positions.get(period),
        y = 145 - (135 * (row.value - low)) / (high - low);
      path += (connected ? " L" : " M") + x + " " + y;
      connected = true;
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
