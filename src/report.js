import { check } from "./catalog.js";

export function dateRange(start, end) {
  for (const day of [start, end]) {
    if (day === undefined) continue;
    const ms = Date.parse(day + "T00:00:00Z");
    check(
      /^\d{4}-\d\d-\d\d$/.test(day) &&
        Number.isFinite(ms) &&
        new Date(ms).toISOString().startsWith(day + "T"),
      "Expected a valid calendar date",
    );
  }
  check(!start || !end || start <= end, "Start date must precede end date");
}

const formatters = new Map();
export function localTime(instant, zone) {
  if (!formatters.has(zone))
    formatters.set(
      zone,
      new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZoneName: "shortOffset",
      }),
    );
  const f = Object.fromEntries(
    formatters
      .get(zone)
      .formatToParts(new Date(instant))
      .map((p) => [p.type, p.value]),
  );
  return {
    day: [f.year, f.month, f.day].join("-"),
    hour: f.hour,
    minute: f.minute,
    offset: f.timeZoneName,
  };
}

function periodFor(grain, t, row) {
  if (grain === "entity") return "";
  if (grain === "hour") return t.day + "T" + t.hour + ":00 " + t.offset;
  if (grain === "day") return t.day;
  const monday = new Date(t.day + "T00:00:00Z");
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return monday.toISOString().slice(0, 10);
}

function bucket() {
  return {
    sum: 0,
    observations: 0,
    missing: 0,
    extreme: null,
  };
}

function add(b, row, metric) {
  b.observations++;
  const v = row.value;
  if (v == null) {
    b.missing++;
    return;
  }
  if (metric.aggregate === "min") b.extreme = Math.min(v, b.extreme ?? v);
  if (metric.aggregate === "max") b.extreme = Math.max(v, b.extreme ?? v);
  b.sum += v;
}

function result(b, metric) {
  let value = null;
  if (b.observations && !b.missing) {
    switch (metric.aggregate) {
      case "min":
      case "max":
        value = b.extreme;
        break;
      case "mean":
        value = b.sum / b.observations;
        break;
      default:
        value = b.sum;
    }
  }
  const out = {
    value: Number.isFinite(value) ? value : null,
    observations: b.observations,
    missing: b.missing,
  };
  return out;
}

export function summarize(rows, metric, view, config, filters, detail = false) {
  const evidence = [];
  const groups = new Map(),
    total = bucket(),
    times = new Map(),
    observed = new Map();
  for (const row of rows) {
    if (row.metric !== metric.id) continue;
    const zone = Object.hasOwn(config.entityTimezones ?? {}, row.entity)
      ? config.entityTimezones[row.entity]
      : config.timezone;
    const timeKey = zone + "|" + row.instant;
    if (!times.has(timeKey)) times.set(timeKey, localTime(row.instant, zone));
    const t = times.get(timeKey);
    if (
      (filters.start && t.day < filters.start) ||
      (filters.end && t.day > filters.end)
    )
      continue;
    const period = periodFor(view.grain, t, row);
    if (filters.period !== undefined && period !== filters.period) continue;
    if (!observed.has(row.entity)) observed.set(row.entity, new Set());
    observed.get(row.entity).add(t.day);
    const key = JSON.stringify([row.entity, period]);
    if (!groups.has(key))
      groups.set(key, {
        entity: row.entity,
        period,
        timezone: zone,
        b: bucket(),
      });
    add(groups.get(key).b, row, metric);
    add(total, row, metric);
    if (detail && evidence.length < 200) {
      const entry = {
        entity: row.entity,
        instant: row.instant,
        period,
        value: row.value,
        timezone: zone,
      };
      evidence.push(entry);
    }
  }
  const output = [...groups.values()].map(({ b, ...group }) => ({
    ...group,
    ...result(b, metric),
  }));
  output.sort(
    (a, b) =>
      a.period.localeCompare(b.period) || a.entity.localeCompare(b.entity),
  );
  const expectedDays =
    filters.start && filters.end
      ? (Date.parse(filters.end) - Date.parse(filters.start)) / 86400000 + 1
      : null;
  const entities = filters.entities ?? [...observed.keys()];
  const coverage = {
    basis: "supplied observations",
    entities: entities.map((entity) => ({
      entity,
      observedDays: observed.get(entity)?.size ?? 0,
      requestedDays: expectedDays,
    })),
    completeDays:
      expectedDays === null || !entities.length
        ? null
        : entities.every((s) => observed.get(s)?.size === expectedDays),
  };
  const summary = result(total, metric);
  return {
    rows: output,
    total: summary,
    coverage,
    ...(detail ? { evidence, evidenceCount: total.observations } : {}),
  };
}
