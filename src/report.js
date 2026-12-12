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

export function summarize(rows, metric, view, config, filters, detail = false, times = new Map()) {
  const evidence = [];
  const groups = new Map(),
    total = bucket(),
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

function shiftDay(day, delta) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + delta);
  return d.getUTCFullYear() < 1 ? null : d.toISOString().slice(0, 10);
}

const numberFormat = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 2,
});
const formatNumber = (value) =>
  numberFormat.format(Object.is(value, -0) ? 0 : value);

function withholds(metric, entities, start, end, reason, open = false) {
  return {
    basis: "observation-based",
    state: "unavailable",
    open,
    reason,
    metric: metric.id,
    unit: metric.unit,
    start: start ?? null,
    end: end ?? null,
    previousStart: null,
    previousEnd: null,
    days: null,
    entities: [...entities],
    current: null,
    previous: null,
    change: null,
    percent: null,
    percentReason: null,
    observations: { current: 0, previous: 0 },
  };
}

// Compares the selected window with the equally long preceding window, recomputing
// each aggregate from raw observations under the original rule.
export function comparePeriods(
  rows,
  metric,
  config,
  { start, end, entities = [], asOf, period, detail, times = new Map() },
) {
  const list = [...new Set(entities)];
  if (detail || period !== undefined)
    return withholds(metric, list, start, end, "Compare full windows in the report view.");
  if (!start || !end)
    return withholds(
      metric,
      list,
      start,
      end,
      "Select a start and end date to compare a preceding period.",
    );
  if (!list.length)
    return withholds(
      metric,
      list,
      start,
      end,
      "No groups are selected for comparison.",
    );
  if (asOf) {
    const zones = new Set(list.map((key) => Object.hasOwn(config.entityTimezones ?? {}, key)
      ? config.entityTimezones[key] : config.timezone));
    for (const zone of zones)
      if (localTime(asOf, zone).day <= end)
        return withholds(metric, list, start, end, "The snapshot predates the close of the selected local dates.", true);
  }
  const days = (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
  const previousEnd = shiftDay(start, -1);
  const previousStart = shiftDay(start, -days);
  if (!previousStart)
    return withholds(metric, list, start, end, "The preceding window is outside the supported calendar.");
  const wanted = new Set(list);
  // Aggregate raw values in the same order as the report, including for means
  // and extrema. Only the coverage test needs a set per entity.
  const current = bucket(),
    previous = bucket(),
    coverage = new Map();
  for (const row of rows) {
    if (row.metric !== metric.id || !wanted.has(row.entity)) continue;
    const zone = Object.hasOwn(config.entityTimezones ?? {}, row.entity)
      ? config.entityTimezones[row.entity]
      : config.timezone;
    const key = zone + "|" + row.instant;
    if (!times.has(key)) times.set(key, localTime(row.instant, zone));
    const day = times.get(key).day;
    if (!coverage.has(row.entity))
      coverage.set(row.entity, { current: new Set(), previous: new Set() });
    const seen = coverage.get(row.entity);
    if (start <= day && day <= end) {
      seen.current.add(day);
      add(current, row, metric);
    } else if (previousStart <= day && day <= previousEnd) {
      seen.previous.add(day);
      add(previous, row, metric);
    }
  }
  const gaps = list.filter((entity) => {
    const seen = coverage.get(entity);
    return (
      (seen?.current.size ?? 0) < days || (seen?.previous.size ?? 0) < days
    );
  });
  if (gaps.length)
    return withholds(
      metric,
      list,
      start,
      end,
      "Incomplete daily coverage for " +
        gaps.slice(0, 3).join(", ") +
        (gaps.length > 3 ? " and " + (gaps.length - 3) + " more" : "") +
        " across both " +
        days +
        "-day windows, so no comparison is shown.",
    );
  const cur = result(current, metric),
    prev = result(previous, metric);
  if (cur.observations + prev.observations === 0)
    return withholds(
      metric,
      list,
      start,
      end,
      "No observations fall inside the compared windows.",
    );
  if (!Number.isFinite(cur.value) || !Number.isFinite(prev.value))
    return withholds(
      metric,
      list,
      start,
      end,
      "Aggregates are unavailable because some observations are missing.",
    );
  const change = cur.value - prev.value;
  if (!Number.isFinite(change))
    return withholds(metric, list, start, end, "The change is outside the numeric range.");
  let percent = null,
    percentReason = null;
  if (prev.value > 0) {
    const relative = (change / prev.value) * 100;
    if (Number.isFinite(relative)) percent = relative;
    else percentReason = "Percentage is outside the numeric range.";
  }
  else if (prev.value === 0) percentReason = "The baseline is zero.";
  else percentReason = "The baseline is negative.";
  return {
    basis: "observation-based",
    state: "ok",
    open: false,
    reason: null,
    metric: metric.id,
    unit: metric.unit,
    start,
    end,
    previousStart,
    previousEnd,
    days,
    entities: list,
    current: cur.value,
    previous: prev.value,
    change,
    percent,
    percentReason,
    observations: {
      current: cur.observations,
      previous: prev.observations,
    },
  };
}

function quantity(n, noun) {
  return formatNumber(n) + " " + noun + (n === 1 ? "" : "s");
}

// Facts use the same filtered groups as the table. A focus is a group and
// period, never an identifier for an individual record.
export function buildInsights({ rows, total, coverage, comparison, metric, config }) {
  const facts = [];
  function addFact(id, text, row) {
    const focus = row ? { entity: row.entity, period: row.period } : null;
    facts.push({ id, text, focus });
  }
  const groups = coverage.entities;
  const days = groups[0]?.requestedDays;
  const noun = config.pack.entityLabel.toLowerCase();
  if (comparison?.state === "ok") {
    const { current, previous, change, percent, percentReason } = comparison;
    const direction = change > 0 ? "rose" : "fell";
    const magnitude = percent === null
      ? formatNumber(Math.abs(change)) + " " + metric.unit
      : formatNumber(Math.abs(percent)) + "%";
    const action = change === 0 ? "held at " + formatNumber(current)
      : direction + " " + magnitude + " from " + formatNumber(previous) + " to " + formatNumber(current);
    addFact("comparison", metric.label + " " + action + " " + metric.unit +
      " versus the previous " + (comparison.days === 1 ? "day" : quantity(comparison.days, "day")) +
      "." + (percentReason ? " " + percentReason : ""));
  }
  if (days != null && groups.length > 0) {
    const observed = groups.reduce((n, g) => n + g.observedDays, 0);
    const requested = groups.length * days;
    addFact("coverage", "Daily coverage · " + formatNumber(observed) + " of " +
      quantity(requested, "group–date pair") + " observed.");
  }

  const measured = rows.filter((row) => Number.isFinite(row.value));
  const zeros = measured.filter((row) => row.value === 0);
  function extreme(id, value) {
    const tied = measured.filter((row) => row.value === value);
    const names = tied.slice(0, 3).map((row) =>
      row.period ? row.entity + " on " + row.period : row.entity);
    const others = tied.length > 3 ? " and " + (tied.length - 3) + " more" : "";
    const label = id === "highest" ? "highest" : "lowest";
    const action = tied.length > 1 ? " tied at the " : " recorded the ";
    addFact(id, names.join(", ") + others + action + label + " " +
      metric.label.toLowerCase() + " of " + formatNumber(value) + " " + metric.unit + ".", tied[0]);
  }
  if (measured.length > 1 && zeros.length !== measured.length) {
    const high = measured.reduce((n, row) => Math.max(n, row.value), -Infinity);
    const low = measured.reduce((n, row) => Math.min(n, row.value), Infinity);
    extreme("highest", high);
    if (low !== high) extreme("lowest", low);
  }
  if (zeros.length) {
    addFact("zeros", quantity(zeros.length, "grouped result") + " measured 0 " +
      metric.unit + ".", zeros[0]);
  }
  if (total.observations) {
    const count = new Set(rows.map((row) => row.entity)).size;
    addFact("observations", quantity(total.observations, "observation") +
      " across " + quantity(count, noun) + ".");
  }
  return { facts, comparison };
}
