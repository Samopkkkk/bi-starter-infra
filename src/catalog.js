import { createHash } from "node:crypto";

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
export function check(condition, message, status) {
  if (!condition) throw new InputError(message, status);
}
export function label(value, max = 120) {
  check(
    typeof value === "string" && value.trim().length > 0 && value.length <= max,
    "Invalid text field",
  );
  return value.trim();
}
const identifier = /^[a-z][a-z0-9_]{0,63}$/;
const pathPattern = /^[A-Za-z_][\w]*(\.[A-Za-z_][\w]*){0,9}$/;
// Validate the wall date before applying the offset. Date.parse can roll
// impossible dates forward into another reporting period.
export function timestamp(value, what = "timestamp") {
  const valid = typeof value === "string" &&
    /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value);
  check(valid, "Invalid " + what);
  const day = value.slice(0, 10);
  const instant = Date.parse(value);
  check(
    Number.isFinite(instant) && new Date(day).toISOString().startsWith(day + "T"),
    "Invalid " + what,
  );
  return new Date(instant).toISOString();
}
const pagingNames = new Set([
  "next", "nextcursor", "nextpage", "nextpagetoken", "nexttoken", "nextlink", "nexturl",
  "cursor", "hasmore", "hasnext", "hasnextpage", "moreresults", "continuationtoken",
  "total", "totalcount", "totalitems", "totalpages", "page", "pagesize", "perpage",
  "offset", "limit", "truncated", "complete", "partial",
]);
const norm = (k) => k.toLowerCase().replace(/[_-]/g, "");
// Only inspect envelope metadata. A token or more-data flag is enough to
// reject a partial replacement. The absence of a flag cannot prove completion.
export function pageSignals(root) {
  const markers = [];
  let more = null;
  const scan = (o, prefix, depth) => {
    for (const k of Object.keys(o)) {
      if (!/^[A-Za-z_]\w{0,63}$/.test(k) || ["constructor", "__proto__", "prototype"].includes(k)) continue;
      const path = prefix ? prefix + "." + k : k,
        v = o[k];
      if (pagingNames.has(norm(k))) {
        if (markers.length < 20) markers.push(path);
        const n = norm(k);
        if (["hasmore", "hasnext", "hasnextpage", "moreresults"].includes(n) && typeof v === "boolean")
          more = more || v;
        else if (n.startsWith("next") || n === "continuationtoken") {
          if (v !== null && v !== "" && v !== undefined && v !== false) more = true;
          else more ??= false;
        } else if ((n === "complete" && v === false) || ((n === "truncated" || n === "partial") && v === true))
          more = true;
      }
      // "page" can itself be a container with a nested continuation flag.
      if (v && typeof v === "object" && !Array.isArray(v) && depth < 2) scan(v, path, depth + 1);
    }
  };
  scan(root, "", 0);
  return { paginationMarkers: markers, indicatesMoreData: more };
}

function fieldPath(path) {
  check(
    typeof path === "string" &&
      pathPattern.test(path) &&
      path
        .split(".")
        .every((k) => !["constructor", "prototype", "__proto__"].includes(k)),
    "Invalid source field path",
  );
}
function catalog(items) {
  check(
    Array.isArray(items) && items.length > 0 && items.length <= 128,
    "Expected a nonempty catalog",
  );
  const ids = new Set();
  for (const item of items) {
    check(
      item &&
        typeof item.id === "string" &&
        identifier.test(item.id) &&
        !ids.has(item.id),
      "Invalid or repeated catalog ID",
    );
    ids.add(item.id);
    label(item.label);
  }
  return ids;
}
export function validatePack(p) {
  check(
    p &&
      p.schema === 1 &&
      typeof p.id === "string" &&
      identifier.test(p.id) &&
      Number.isSafeInteger(p.version) &&
      p.version > 0,
    "Unsupported pack",
  );
  label(p.entityLabel);
  const metrics = catalog(p.metrics);
  catalog(p.views);
  for (const m of p.metrics) {
    label(m.unit);
    check(
      ["sum", "mean", "min", "max"].includes(m.aggregate),
      "Unknown aggregation",
    );
  }
  for (const v of p.views) {
    check(
      metrics.has(v.metric) &&
        ["entity", "hour", "day", "week"].includes(v.grain),
      "Unknown view metric or grain",
    );
  }
  check(
    p.mapping && p.mapping.measures && typeof p.mapping.measures === "object",
    "Missing connector mapping",
  );
  fieldPath(p.mapping.entity);
  fieldPath(p.mapping.timestamp);
  for (const id of metrics) fieldPath(p.mapping.measures[id]);
  check(
    Object.keys(p.mapping.measures).every((id) => metrics.has(id)),
    "Mapping contains unknown metric",
  );
  check(
    Array.isArray(p.sample) && p.sample.length > 0 && p.sample.length <= 1000,
    "Provide 1–1000 synthetic preview records",
  );
  const rows = normalize(p, p.sample);
  for (const id of metrics)
    check(
      rows.some((r) => r.metric === id),
      "Missing sample for " + id,
    );
  return p;
}
function field(row, path) {
  let v = row;
  for (const k of path.split(".")) {
    if (!v || typeof v !== "object" || !Object.hasOwn(v, k)) return undefined;
    v = v[k];
  }
  return v;
}
// A complete snapshot contains at most one measurement per entity, instant and metric.
export function normalize(pack, rows) {
  check(
    Array.isArray(rows) && rows.length <= 100000,
    "Invalid snapshot row count",
  );
  const output = [],
    seen = new Set();
  for (const [index, row] of rows.entries()) {
    const entity = label(field(row, pack.mapping.entity));
    const instant = timestamp(field(row, pack.mapping.timestamp), "timestamp at row " + index);
    for (const [metric, path] of Object.entries(pack.mapping.measures)) {
      const value = field(row, path);
      if (value == null) continue;
      check(Number.isFinite(value), "Invalid measurement at row " + index);
      const key = JSON.stringify([entity, instant, metric]);
      check(!seen.has(key), "Duplicate measurement at row " + index);
      seen.add(key);
      output.push({ entity, instant, metric, value });
    }
  }
  return output;
}
export function contract(pack) {
  // A label or view edit can reuse observations. A changed mapping or unit needs a fresh import.
  const data = [
    pack.id,
    pack.mapping.entity,
    pack.mapping.timestamp,
    ...pack.metrics
      .map((m) => [m.id, m.unit, pack.mapping.measures[m.id]])
      .sort((a, b) => a[0].localeCompare(b[0])),
  ];
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
export function validateConfig(c) {
  check(c && typeof c === "object", "Invalid project config");
  label(c.name);
  label(c.introduction, 2000);
  label(c.timezone);
  try {
    new Intl.DateTimeFormat("en", { timeZone: c.timezone });
  } catch {
    throw new InputError("Unknown timezone");
  }
  check(["preview", "live"].includes(c.defaultMode), "Unknown source mode");
  if (c.presentation) {
    const { accent, brand, clock } = c.presentation;
    if (accent !== undefined)
      check(/^#[0-9a-f]{6}$/i.test(accent), "Invalid brand color");
    if (brand !== undefined) label(brand);
    if (clock !== undefined)
      check(["12h", "24h"].includes(clock), "Invalid clock");
  }
  if (c.entityTimezones) {
    check(
      typeof c.entityTimezones === "object" && !Array.isArray(c.entityTimezones),
      "Invalid entity timezones",
    );
    for (const [entity, zone] of Object.entries(c.entityTimezones)) {
      label(entity);
      label(zone);
      try {
        new Intl.DateTimeFormat("en", { timeZone: zone });
      } catch {
        throw new InputError("Unknown entity timezone");
      }
    }
  }
  validatePack(c.pack);
  return c;
}
