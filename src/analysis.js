// Offline profiling for local JSON data and OpenAPI 3 documents. Nothing here
// opens a socket, resolves a host or follows an external reference. Output
// describes structure and counts. It never echoes source values.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { label, timestamp, pageSignals } from "./catalog.js";

export const LIMITS = Object.freeze({
  bytes: 16 * 1024 * 1024,
  nesting: 64,
  records: 100000,
  fields: 500,
  pathSegments: 10,
  arrayItems: 20,
  distinctValues: 2000000,
  keyFields: 8,
  paths: 1000,
  operations: 2000,
  parameters: 100,
  schemaFields: 300,
  schemaDepth: 8,
  schemaVisits: 50000,
  refChain: 32,
});
export class AnalysisError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = 400;
  }
}
const fail = (code, message) => {
  throw new AnalysisError(code, message);
};
const has = (o, k) => Object.hasOwn(o, k);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const unsafe = new Set(["constructor", "prototype", "__proto__"]);
const segment = /^[A-Za-z_]\w{0,63}$/;
const dotted = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*){0,9}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const mappableKey = (k) => segment.test(k) && !unsafe.has(k);
const count = (o, k, n = 1) => (o[k] = (o[k] ?? 0) + n);
function typeName(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}
function validTimestamp(v) {
  try {
    return timestamp(v);
  } catch {
    return null;
  }
}

// Reading -------------------------------------------------------------------

function nestingWithin(text, max) {
  let depth = 0,
    quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (quoted) {
      if (c === 92) i++;
      else if (c === 34) quoted = false;
    } else if (c === 34) quoted = true;
    else if (c === 91 || c === 123) {
      if (++depth > max) return false;
    } else if (c === 93 || c === 125) depth--;
  }
  return true;
}
// Parser messages quote the input, so only a location is reported.
function location(message, text) {
  const lc = /line (\d+) column (\d+)/.exec(message);
  if (lc) return " at line " + lc[1] + ", column " + lc[2];
  const at = /position (\d+)/.exec(message);
  if (!at) return "";
  const before = text.slice(0, +at[1]).split("\n");
  return " at line " + before.length + ", column " + (before.at(-1).length + 1);
}
export function readLocalJson(file, limit = LIMITS.bytes) {
  if (typeof file !== "string" || !file.trim()) fail("usage", "Provide a local JSON file path");
  if (/^[a-z][a-z0-9+.-]+:/i.test(file))
    fail("not_local", "Only local file paths are accepted. URLs are never fetched.");
  let fd, bytes;
  try {
    // Non-blocking open keeps a named pipe from stalling before the type check.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    fail("unreadable", e.code === "ENOENT" ? "File not found" : "File could not be opened");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) fail("not_file", "Path is not a regular file");
    if (stat.size > limit) fail("too_large", "File exceeds the " + limit + " byte limit");
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let n = 0;
    for (let r; n < buffer.length && (r = readSync(fd, buffer, n, buffer.length - n, null)); ) n += r;
    if (n !== stat.size) fail("changed", "File changed while it was read");
    bytes = buffer.subarray(0, n);
  } finally {
    closeSync(fd);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail("encoding", "File is not valid UTF-8 text");
  }
  if (!text.trim()) fail("empty", "File is empty");
  if (!nestingWithin(text, LIMITS.nesting))
    fail("too_deep", "JSON nesting exceeds " + LIMITS.nesting + " levels");
  let value;
  try {
    value = JSON.parse(text);
  } catch (e) {
    fail("malformed_json", "Malformed JSON" + location(String(e?.message), text));
  }
  return {
    value,
    source: { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
  };
}

// Data profile ----------------------------------------------------------------

const norm = (k) => k.toLowerCase().replace(/[_-]/g, "");
function arrayPaths(root, prefix = "", depth = 0, out = []) {
  if (!isObject(root) || depth > 3) return out;
  for (const k of Object.keys(root)) {
    if (out.length >= 10 || !mappableKey(k)) continue;
    const path = prefix ? prefix + "." + k : k;
    if (Array.isArray(root[k])) out.push(path);
    else arrayPaths(root[k], path, depth + 1, out);
  }
  return out;
}
function locate(root, path) {
  if (path !== undefined) {
    if (typeof path !== "string" || !dotted.test(path) || path.split(".").some((k) => unsafe.has(k)))
      fail("usage", "--records must be a dotted field path such as data.items");
    let v = root;
    for (const k of path.split(".")) {
      if (!isObject(v) || !has(v, k)) fail("records_not_found", "No value at --records " + path);
      v = v[k];
    }
    if (!Array.isArray(v)) fail("records_not_array", "The value at --records " + path + " is not an array");
    return { shape: path === "records" ? "records" : "path", recordsPath: path, records: v };
  }
  if (Array.isArray(root)) return { shape: "array", recordsPath: null, records: root };
  if (isObject(root) && Array.isArray(root.records))
    return { shape: "records", recordsPath: "records", records: root.records };
  const found = arrayPaths(root);
  fail(
    "no_records",
    "Expected a JSON array, an object with a records array, or --records PATH." +
      (found.length ? " Arrays exist at: " + found.join(", ") : ""),
  );
}
// Pagination or completeness markers beside the records, reported by name only.
function envelope(root, shape) {
  if (!isObject(root)) return null;
  const out = pageSignals(root);
  if (shape === "records") {
    out.snapshot = {
      workspace: !has(root, "workspace") ? "absent" : typeof root.workspace === "string" && uuid.test(root.workspace) ? "uuid" : "invalid",
      asOf: !has(root, "asOf") ? "absent" : validTimestamp(root.asOf) ? "offset_timestamp" : "invalid",
      complete: !has(root, "complete") ? "absent" : root.complete === true ? "true" : root.complete === false ? "false" : "invalid",
    };
  }
  return out;
}
const localTime = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?$/;
const looseTime = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/;
const dateOnly = /^\d{4}-\d\d-\d\d$/;
const numericText = /^\s*-?\d+(\.\d+)?([eE][+-]?\d+)?\s*$/;
function newField(path, mappable, inArray) {
  return {
    path, mappable, inArray, types: {}, present: 0, occurrences: 0, nulls: 0, zero: 0, emptyString: 0,
    last: -1, distinct: inArray ? null : new Set(), exact: true,
    str: { count: 0, min: Infinity, max: 0, numeric: 0, invalidLabel: 0 },
    num: { count: 0, negative: 0, unsafeInteger: 0, epochSeconds: 0, epochMillis: 0 },
    arr: { count: 0, empty: 0, max: 0 },
    time: { offset: 0, local: 0, dateOnly: 0, unsupported: 0, offsets: new Set(), first: Infinity, last: -Infinity },
  };
}
function profile(records) {
  const fields = new Map(),
    nonObject = {},
    flags = { fieldLimit: false, depthLimit: false, distinctBudget: false, arraySample: false };
  let budget = LIMITS.distinctValues,
    objects = 0;
  const analyzed = Math.min(records.length, LIMITS.records);
  function observe(path, value, mappable, inArray, depth, r) {
    let f = fields.get(path);
    if (!f) {
      if (fields.size >= LIMITS.fields) return void (flags.fieldLimit = true);
      fields.set(path, (f = newField(path, mappable, inArray)));
    }
    if (f.last !== r) {
      f.present++;
      f.last = r;
    }
    f.occurrences++;
    const t = typeName(value);
    let distinctValue = value;
    count(f.types, t);
    if (t === "null") f.nulls++;
    else if (t === "integer" || t === "number") {
      const n = f.num;
      n.count++;
      if (value === 0) f.zero++;
      if (value < 0) n.negative++;
      if (t === "integer" && !Number.isSafeInteger(value)) n.unsafeInteger++;
      if (value >= 1e9 && value < 1e10) n.epochSeconds++;
      if (value >= 1e12 && value < 1e13) n.epochMillis++;
    } else if (t === "string") {
      const s = f.str;
      s.count++;
      if (value === "") f.emptyString++;
      s.min = Math.min(s.min, value.length);
      s.max = Math.max(s.max, value.length);
      if (value.length <= 40 && numericText.test(value)) s.numeric++;
      try {
        label(value);
      } catch {
        s.invalidLabel++;
      }
      if (value.length <= 40 && /^\d{4}-\d\d-\d\d/.test(value)) {
        const instant = validTimestamp(value);
        if (instant) {
          distinctValue = instant;
          f.time.offset++;
          if (f.time.offsets.size < 12) f.time.offsets.add(/(Z|[+-]\d\d:\d\d)$/.exec(value)[1]);
          const ms = Date.parse(instant);
          f.time.first = Math.min(f.time.first, ms);
          f.time.last = Math.max(f.time.last, ms);
        } else if (dateOnly.test(value)) f.time.dateOnly++;
        else if (localTime.test(value)) f.time.local++;
        else if (looseTime.test(value)) f.time.unsupported++;
      }
    } else if (t === "array") {
      const a = f.arr;
      a.count++;
      if (!value.length) a.empty++;
      a.max = Math.max(a.max, value.length);
      if (value.length > LIMITS.arrayItems) flags.arraySample = true;
      if (depth >= LIMITS.pathSegments) return void (flags.depthLimit = true);
      for (const item of value.slice(0, LIMITS.arrayItems)) {
        if (isObject(item)) visit(item, path + "[]", false, true, depth + 1, r);
        else observe(path + "[]", item, false, true, depth + 1, r);
      }
    } else if (t === "object") {
      if (depth >= LIMITS.pathSegments) return void (flags.depthLimit = true);
      visit(value, path, mappable, inArray, depth, r);
    }
    if (f.distinct && t !== "object" && t !== "array" && t !== "null") {
      if (f.distinct.has(distinctValue)) return;
      if (budget > 0) {
        budget--;
        f.distinct.add(distinctValue);
      } else {
        f.exact = false;
        flags.distinctBudget = true;
      }
    }
  }
  function visit(obj, prefix, mappable, inArray, depth, r) {
    for (const key of Object.keys(obj)) {
      const ok = mappableKey(key);
      observe((prefix ? prefix + "." : "") + (ok ? key : "*"), obj[key], mappable && ok, inArray, depth + 1, r);
    }
  }
  for (let r = 0; r < analyzed; r++) {
    const rec = records[r];
    if (!isObject(rec)) count(nonObject, typeName(rec));
    else {
      objects++;
      visit(rec, "", true, false, 0, r);
    }
  }
  return { fields: [...fields.values()], objects, analyzed, nonObject, flags };
}
function scalarOnly(f) {
  return Object.keys(f.types).every((t) => t !== "object" && t !== "array");
}
function fieldReport(f, objects) {
  const out = {
    path: f.path,
    mappable: f.mappable,
    level: f.inArray ? "array_item" : "record",
    types: f.types,
    present: f.present,
    absent: objects - f.present,
    null: f.nulls,
    zero: f.zero,
    emptyString: f.emptyString,
  };
  if (f.inArray) out.occurrences = f.occurrences;
  if (f.distinct && scalarOnly(f) && f.nulls < f.occurrences) {
    out.distinct = { count: f.distinct.size, exact: f.exact };
    out.unique = f.exact && f.nulls === 0 && f.present === objects && f.distinct.size === objects;
  }
  if (f.str.count)
    out.string = {
      count: f.str.count, minLength: f.str.min, maxLength: f.str.max,
      numericText: f.str.numeric, invalidLabel: f.str.invalidLabel,
    };
  if (f.num.count) out.number = { ...f.num };
  if (f.arr.count) out.array = { count: f.arr.count, empty: f.arr.empty, maxLength: f.arr.max };
  const t = f.time;
  if (t.offset + t.local + t.dateOnly + t.unsupported) {
    out.timestamps = {
      offset: t.offset, withoutOffset: t.local, dateOnly: t.dateOnly, unsupported: t.unsupported,
      offsets: [...t.offsets].sort(),
      spanDays: t.offset ? Math.round(((t.last - t.first) / 864e5) * 100) / 100 : null,
    };
  }
  return out;
}
function read(row, path) {
  let v = row;
  for (const k of path.split(".")) {
    if (!isObject(v) || !has(v, k)) return undefined;
    v = v[k];
  }
  return v;
}
// Exact candidate keys observed in this file. They are not source guarantees.
function keys(fields, records, objects, analyzed) {
  const eligible = fields.filter(
    (f) => !f.inArray && f.mappable && scalarOnly(f) && f.present === objects && f.nulls === 0 && f.exact && objects > 0,
  );
  const single = eligible.filter((f) => f.distinct.size === objects).map((f) => [f.path]);
  const pool = eligible
    .filter((f) => f.distinct.size > 1 && f.distinct.size < objects)
    .slice(0, LIMITS.keyFields);
  const pairs = [];
  const value = (f, row) => {
    const v = read(row, f.path);
    return f.time.offset === f.occurrences ? "t" + timestamp(v) : typeof v + ":" + v;
  };
  for (let i = 0; i < pool.length; i++)
    for (let j = i + 1; j < pool.length; j++) {
      const seen = new Set();
      let unique = true;
      for (let r = 0; r < analyzed && unique; r++) {
        if (!isObject(records[r])) continue;
        const k = JSON.stringify([value(pool[i], records[r]), value(pool[j], records[r])]);
        if (seen.has(k)) unique = false;
        seen.add(k);
      }
      if (unique) pairs.push([pool[i].path, pool[j].path]);
    }
  return {
    single,
    pairs,
    pairFieldsChecked: pool.map((f) => f.path),
    rule:
      "Keys hold for the analyzed records only. Single fields must be present, non-null and distinct in every object record. " +
      "Pairs are checked among the first " + LIMITS.keyFields +
      " complete non-unique, non-constant scalar fields. Offset timestamps compare as instants.",
  };
}
function metricId(path, used) {
  let id = path.split(".").at(-1).toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^[^a-z]+/, "").slice(0, 56) || "metric";
  let candidate = id;
  for (let n = 2; used.has(candidate); n++) candidate = id + "_" + n;
  used.add(candidate);
  return candidate;
}
function mapping(fields, records, objects, analyzed) {
  const record = fields.filter((f) => !f.inArray && f.mappable && scalarOnly(f));
  const complete = (f) => f.present === objects && f.nulls === 0;
  const entity = [],
    time = [],
    measures = [];
  for (const f of record) {
    const types = Object.keys(f.types).filter((t) => t !== "null");
    const timed = f.time.offset + f.time.local + f.time.dateOnly + f.time.unsupported;
    if (types.length === 1 && types[0] === "string" && !timed) {
      const reason = !complete(f) ? "missing_or_null" : f.str.invalidLabel ? "blank_or_over_120_chars" : null;
      entity.push({ path: f.path, status: reason ? "not_ready" : "ready", reason, distinct: f.distinct.size, unique: f.distinct.size === objects });
    } else if (types.length && types.every((t) => t === "integer") && !f.num.epochSeconds && !f.num.epochMillis && f.distinct.size < objects)
      entity.push({ path: f.path, status: "not_ready", reason: "number_to_string", distinct: f.distinct.size, unique: false });
    if (timed || f.num.epochSeconds || f.num.epochMillis) {
      const t = f.time;
      const reason = !complete(f) ? "missing_or_null"
        : t.offset === f.occurrences ? null
        : t.local ? "no_offset"
        : t.dateOnly ? "date_only"
        : f.num.epochSeconds ? "epoch_seconds"
        : f.num.epochMillis ? "epoch_milliseconds"
        : "unsupported_format";
      time.push({ path: f.path, status: reason ? "not_ready" : "ready", reason, offsets: [...t.offsets].sort() });
    }
    if (!timed && !f.num.epochSeconds && !f.num.epochMillis) {
      const numeric = types.length && types.every((t) => t === "integer" || t === "number");
      if (numeric) {
        // A small sample of distinct integer readings is common. Only flag
        // likely identifiers when the field name also supports that role.
        const name = f.path.split(".").at(-1).replace(/([a-z])([A-Z])/g, "$1_$2");
        const idLike = /(^|_)(id|key|code|identifier|index|serial|sequence)$/i.test(name);
        const reason = f.num.unsafeInteger ? "unsafe_integer" : null;
        measures.push({ path: f.path, status: reason ? "not_ready" : "ready", reason,
          missing: objects - f.present + f.nulls, zero: f.zero, idLike });
      }
      else if (types.length === 1 && types[0] === "string" && f.str.numeric === f.str.count)
        measures.push({ path: f.path, status: "not_ready", reason: "numeric_text", missing: objects - f.present + f.nulls, zero: 0, idLike: false });
    }
  }
  const order = (a, b) => (a.status === "ready" ? 0 : 1) - (b.status === "ready" ? 0 : 1);
  entity.sort((a, b) => order(a, b) || (a.unique - b.unique) || ((a.distinct > 1 ? 0 : 1) - (b.distinct > 1 ? 0 : 1)));
  time.sort(order);
  const e = entity.find((c) => c.status === "ready"),
    t = time.find((c) => c.status === "ready"),
    used = new Set(),
    chosen = measures.filter((m) => m.status === "ready" && !m.idLike).slice(0, 16);
  const draft = e && t && chosen.length
    ? { entity: e.path, timestamp: t.path, measures: Object.fromEntries(chosen.map((m) => [metricId(m.path, used), m.path])) }
    : null;
  return {
    entity: entity.slice(0, 8),
    timestamp: time.slice(0, 8),
    measures: measures.slice(0, 32),
    draft,
    missingRoles: draft ? [] : [!e && "entity", !t && "timestamp", !chosen.length && "measure"].filter(Boolean),
    importCheck: draft ? importCheck(draft, records, analyzed) : null,
  };
}
// Mirrors snapshot normalization without stopping at the first problem.
function importCheck(draft, records, analyzed) {
  const out = { observations: 0, invalidEntity: 0, invalidTimestamp: 0, invalidMeasurement: 0, duplicateMeasurement: 0, nonObject: 0 };
  const seen = new Set();
  for (let r = 0; r < analyzed; r++) {
    const row = records[r];
    if (!isObject(row)) {
      out.nonObject++;
      continue;
    }
    let entity, instant;
    try {
      entity = label(read(row, draft.entity));
    } catch {
      out.invalidEntity++;
    }
    if (!(instant = validTimestamp(read(row, draft.timestamp)))) out.invalidTimestamp++;
    for (const [metric, path] of Object.entries(draft.measures)) {
      const v = read(row, path);
      if (v == null) continue;
      if (!Number.isFinite(v)) {
        out.invalidMeasurement++;
        continue;
      }
      const k = JSON.stringify([entity, instant, metric]);
      if (entity !== undefined && instant && seen.has(k)) out.duplicateMeasurement++;
      seen.add(k);
      out.observations++;
    }
  }
  out.wouldImport =
    out.observations > 0 && records.length <= LIMITS.records &&
    !out.invalidEntity && !out.invalidTimestamp && !out.invalidMeasurement && !out.duplicateMeasurement && !out.nonObject;
  return out;
}
function duplicateRecords(records, analyzed) {
  const seen = new Set();
  let n = 0;
  for (let r = 0; r < analyzed; r++) {
    const h = createHash("sha256").update(JSON.stringify(records[r]) ?? "").digest("base64");
    if (seen.has(h)) n++;
    seen.add(h);
  }
  return n;
}
const dataWarnings = {
  records_truncated: "Only the first " + LIMITS.records + " records were analyzed. Snapshot import accepts at most " + LIMITS.records + ".",
  non_object_records: "Some records are not objects. Snapshot import rejects them.",
  field_limit: "More than " + LIMITS.fields + " distinct field paths. Later paths were not profiled.",
  depth_limit: "Values nested deeper than " + LIMITS.pathSegments + " path segments were not profiled.",
  array_sample: "Only the first " + LIMITS.arrayItems + " items of each nested array were profiled.",
  distinct_budget: "Distinct-value tracking reached its budget. Some distinct counts are lower bounds.",
  more_data: "Pagination or completeness markers suggest the source has more data than this file.",
  incomplete_snapshot: "The snapshot declares complete: false. Import rejects incomplete snapshots.",
  empty_records: "The records array is empty. Import accepts it only with complete: true and clears the binding.",
  mixed_offsets: "A timestamp field uses more than one UTC offset. Check daylight-saving or mixed sources before grouping by day.",
  unsafe_integers: "Some integers exceed the safe range and may have lost precision when parsed.",
  duplicate_records: "Some records are exact duplicates of earlier records.",
};
export function analyzeData(root, { records: recordsPath, source } = {}) {
  const { shape, recordsPath: path, records } = locate(root, recordsPath);
  const p = profile(records);
  const fields = p.fields.map((f) => fieldReport(f, p.objects));
  const env = shape === "array" ? null : envelope(root, shape);
  const map = mapping(p.fields, records, p.objects, p.analyzed);
  if (map.importCheck) {
    const blocked = [];
    if (env?.indicatesMoreData) blocked.push("more_data");
    if (env?.snapshot && Object.values(env.snapshot).includes("invalid")) blocked.push("invalid_envelope");
    if (blocked.length) {
      map.importCheck.blockedBy = blocked;
      map.importCheck.wouldImport = false;
    }
  }
  const duplicates = duplicateRecords(records, p.analyzed);
  const warnings = [];
  const warn = (code, when) => when && warnings.push({ code, message: dataWarnings[code] });
  warn("records_truncated", records.length > p.analyzed);
  warn("non_object_records", Object.keys(p.nonObject).length > 0);
  warn("field_limit", p.flags.fieldLimit);
  warn("depth_limit", p.flags.depthLimit);
  warn("array_sample", p.flags.arraySample);
  warn("distinct_budget", p.flags.distinctBudget);
  warn("more_data", env?.indicatesMoreData === true);
  warn("incomplete_snapshot", env?.snapshot?.complete === "false");
  warn("empty_records", records.length === 0);
  warn("mixed_offsets", p.fields.some((f) => f.time.offsets.size > 1));
  warn("unsafe_integers", p.fields.some((f) => f.num.unsafeInteger > 0));
  warn("duplicate_records", duplicates > 0);
  return {
    kind: "bi-data-profile",
    schema: 1,
    offline: true,
    ...(source ? { source } : {}),
    input: { shape, recordsPath: path, envelope: env },
    records: {
      total: records.length,
      analyzed: p.analyzed,
      objects: p.objects,
      nonObject: p.nonObject,
      duplicateRecords: duplicates,
    },
    fields,
    keys: keys(p.fields, records, p.objects, p.analyzed),
    mapping: map,
    warnings,
    assumptions: [
      "Counts describe this file only. They do not establish that the source is complete.",
      "Candidate keys and mappings are observations, not guarantees. Confirm them with the data owner.",
      "Absent and null values are missing. Zero is an observed value.",
      "No remote source was contacted.",
    ],
    limits: LIMITS,
  };
}
export function analyzeDataFile(file, options = {}) {
  const { value, source } = readLocalJson(file);
  return analyzeData(value, { ...options, source });
}

// OpenAPI profile -------------------------------------------------------------

const methods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const primitive = new Set(["string", "number", "integer", "boolean", "array", "object", "null"]);
const safeName = (n) => (typeof n === "string" && /^[A-Za-z0-9_.$@:-]{1,128}$/.test(n) ? n : null);
const credentialName = /auth|token|secret|key|session|cookie|password|signature/i;
const requestPaging = {
  cursor: ["cursor", "after", "before", "pagetoken", "nextpagetoken", "startingafter", "endingbefore", "continuationtoken", "nexttoken", "starttoken"],
  offset: ["offset", "skip", "start"],
  page: ["page", "pagenumber", "pageindex"],
  size: ["limit", "pagesize", "perpage", "size", "top", "maxresults", "count"],
};
const responsePaging = ["next", "nextcursor", "nextpage", "nextpagetoken", "nexttoken", "nextlink", "nexturl", "cursor", "hasmore", "hasnext", "hasnextpage", "moreresults", "continuationtoken", "total", "totalcount", "totalitems", "totalpages", "page", "pagesize", "perpage", "offset", "limit"];
const pagingHeaders = ["link", "xtotalcount", "xnextcursor", "xnextpage", "xcontinuationtoken"];
const apiWarnings = {
  external_ref: "External references were not followed.",
  dangling_ref: "Some local references do not resolve.",
  ref_cycle: "Some reference chains loop without reaching a schema.",
  recursive_ref: "Recursive schemas were expanded once and then marked recursive.",
  malformed_ref: "Some $ref values are not strings.",
  invalid_route: "Some path keys are not relative routes and were skipped.",
  invalid_operation: "Some operations are not objects and were skipped.",
  invalid_parameter: "Some parameters lack a valid name or location.",
  duplicate_parameter: "Some operations declare the same parameter twice at one level.",
  path_parameter_not_required: "Some path parameters do not declare required: true. They are reported as required.",
  undeclared_path_parameter: "Some route templates use parameters that are not declared.",
  undeclared_security_scheme: "Some security requirements name schemes that are not declared.",
  invalid_status: "Some response keys are not valid status codes.",
  truncated: "Limits were reached. Some paths, operations, parameters or fields were not profiled.",
  credential_parameter: "Some header, query or cookie parameters look like credentials. Their names are withheld.",
};
function pointer(doc, ref) {
  if (ref === "#") return doc;
  if (!ref.startsWith("#/")) return undefined;
  let v = doc;
  for (const raw of ref.slice(2).split("/")) {
    let k;
    try {
      k = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    } catch {
      return undefined;
    }
    if (v === null || typeof v !== "object" || !has(v, k)) return undefined;
    v = v[k];
  }
  return v;
}
// Returns the target and the refs crossed. Remote refs are never loaded.
function resolve(ctx, node, stack = new Set()) {
  const refs = [];
  while (isObject(node) && has(node, "$ref")) {
    const ref = node.$ref;
    if (typeof ref !== "string") return ctx.warn("malformed_ref"), { node: null, issue: "malformed_ref", refs };
    if (!ref.startsWith("#")) return ctx.warn("external_ref"), { node: null, issue: "external_ref", refs };
    // An ancestor ref is legitimate recursion. A ref chain that loops never reaches a schema.
    if (stack.has(ref)) return ctx.warn("recursive_ref"), { node: null, issue: "recursive", refs };
    if (refs.includes(ref) || refs.length >= LIMITS.refChain)
      return ctx.warn("ref_cycle"), { node: null, issue: "cycle", refs };
    refs.push(ref);
    node = pointer(ctx.doc, ref);
    if (node === undefined) return ctx.warn("dangling_ref"), { node: null, issue: "dangling_ref", refs };
  }
  return { node, issue: null, refs };
}
function typeOf(s) {
  let t = s.type,
    nullable = s.nullable === true;
  if (Array.isArray(t)) {
    nullable ||= t.includes("null");
    t = t.filter((x) => x !== "null" && primitive.has(x));
    t = t.length === 1 ? t[0] : t.length ? t.join("|") : "null";
  } else if (typeof t === "string") t = primitive.has(t) ? t : "unknown";
  else if (isObject(s.properties) || s.additionalProperties) t = "object";
  else if (s.items) t = "array";
  else if (Array.isArray(s.allOf)) t = "allOf";
  else if (Array.isArray(s.oneOf)) t = "oneOf";
  else if (Array.isArray(s.anyOf)) t = "anyOf";
  else t = "any";
  return { type: t, nullable };
}
function describe(ctx, schema, stack = new Set(), depth = 0) {
  const { node, issue, refs } = resolve(ctx, schema, stack);
  if (issue === "recursive") return { type: "recursive" };
  if (issue) return { type: "unresolved", reason: issue };
  if (!isObject(node)) return { type: "any" };
  const { type, nullable } = typeOf(node),
    out = { type };
  if (nullable) out.nullable = true;
  if (typeof node.format === "string" && /^[\w.-]{1,40}$/.test(node.format)) out.format = node.format;
  if (Array.isArray(node.enum)) out.enumValues = node.enum.length;
  if (type === "array" && depth < 3) out.items = describe(ctx, node.items, new Set([...stack, ...refs]), depth + 1);
  for (const k of ["oneOf", "anyOf"]) if (Array.isArray(node[k])) out.variants = node[k].length;
  return out;
}
// Flattens a body schema into field paths. Arrays use [] and the root is "".
function shape(ctx, schema) {
  const fields = [],
    arrays = [],
    state = { truncated: false, visits: 0 };
  const add = (list, item) => (fields.length + arrays.length < LIMITS.schemaFields ? list.push(item) : (state.truncated = true));
  function visit() {
    if (++state.visits <= LIMITS.schemaFields * 6 && ctx.remaining-- > 0) return true;
    state.truncated = true;
    return false;
  }
  function walk(s, path, stack, depth, conditional) {
    // Shared components can fan out without cycling, so total work is capped.
    if (!visit()) return { type: "any" };
    const { node, issue, refs } = resolve(ctx, s, stack);
    if (issue || !isObject(node)) return { type: issue === "recursive" ? "recursive" : issue ? "unresolved" : "any" };
    const inner = new Set([...stack, ...refs]);
    const info = typeOf(node);
    if (depth >= LIMITS.schemaDepth) return (state.truncated = true), info;
    const props = [], req = new Set();
    const collect = (n, cond, guard, level) => {
      if (level > LIMITS.schemaDepth || !visit()) return void (state.truncated = true);
      if (isObject(n.properties)) {
        for (const k in n.properties) {
          if (!has(n.properties, k)) continue;
          if (props.length >= LIMITS.schemaFields) return void (state.truncated = true);
          props.push([k, n.properties[k], cond]);
        }
      }
      if (Array.isArray(n.required) && !cond) {
        if (n.required.length > LIMITS.schemaFields) state.truncated = true;
        for (const k of n.required.slice(0, LIMITS.schemaFields)) req.add(k);
      }
      for (const key of ["allOf", "oneOf", "anyOf"])
        for (const part of Array.isArray(n[key]) ? n[key] : []) {
          if (!visit()) return;
          const r = resolve(ctx, part, guard);
          if (isObject(r.node)) collect(r.node, cond || key !== "allOf", new Set([...guard, ...r.refs]), level + 1);
        }
    };
    collect(node, conditional, inner, 0);
    const seen = new Set();
    for (const [k, v, cond] of props) {
      if (fields.length + arrays.length >= LIMITS.schemaFields || !visit()) {
        state.truncated = true;
        break;
      }
      const name = safeName(k);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const p = path ? path + "." + name : name;
      // List a parent before its children, then fill in its resolved type.
      const entry = { path: p, type: "any", required: req.has(k) && !cond, ...(cond ? { conditional: true } : {}) };
      add(fields, entry);
      const child = walk(v, p, inner, depth + 1, cond);
      entry.type = child.type;
      if (child.nullable) entry.nullable = true;
    }
    if (info.type === "array" || node.items) {
      const items = resolve(ctx, node.items, inner);
      const itemType = isObject(items.node) ? typeOf(items.node).type : items.issue === "recursive" ? "recursive" : "unresolved";
      add(arrays, { path, items: itemType });
      if (isObject(items.node)) walk(node.items, path + "[]", inner, depth + 1, conditional);
    }
    if (!props.length && node.additionalProperties && info.type === "object") info.map = true;
    return info;
  }
  const root = walk(schema, "", new Set(), 0, false);
  const recordArrays = arrays
    .filter((a) => a.items === "object" && (a.path === "" || /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(a.path)))
    .map((a) => ({ path: a.path || "(root)", recordsOption: a.path ? "--records " + a.path : null }));
  return { type: root.type, ...(root.map ? { map: true } : {}), fields, arrays, recordArrays, truncated: state.truncated };
}
function mediaTypes(ctx, content) {
  if (!isObject(content)) return [];
  return Object.keys(content)
    .map((m) => m.split(";")[0].trim().toLowerCase())
    .filter((m) => /^[\w.+-]+\/[\w.+*-]+$/.test(m));
}
function pickSchema(content) {
  if (!isObject(content)) return undefined;
  const keys = Object.keys(content);
  const k = keys.find((m) => /^application\/json\b/i.test(m)) ?? keys.find((m) => /\+json\b/i.test(m)) ?? keys[0];
  return k && isObject(content[k]) ? content[k].schema : undefined;
}
function parameters(ctx, pathLevel, opLevel, route) {
  const merged = new Map();
  let truncated = false;
  for (const [level, list] of [["path", pathLevel], ["operation", opLevel]]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      ctx.warn("invalid_parameter");
      continue;
    }
    const local = new Set();
    for (const raw of list) {
      if (merged.size >= LIMITS.parameters) {
        truncated = true;
        break;
      }
      const { node: p } = resolve(ctx, raw);
      if (!isObject(p) || typeof p.name !== "string" || !["path", "query", "header", "cookie"].includes(p.in)) {
        if (p !== null) ctx.warn("invalid_parameter");
        continue;
      }
      const key = p.in + "\u0000" + (p.in === "header" ? p.name.toLowerCase() : p.name);
      if (local.has(key)) ctx.warn("duplicate_parameter");
      local.add(key);
      const paging = p.in === "query" && requestPaging.cursor.includes(norm(p.name));
      const secret = p.in !== "path" && !paging && credentialName.test(p.name);
      if (secret) ctx.warn("credential_parameter");
      if (p.in === "path" && p.required !== true) ctx.warn("path_parameter_not_required");
      const out = {
        name: secret ? null : safeName(p.name),
        in: p.in,
        required: p.in === "path" || p.required === true,
        schema: describe(ctx, p.schema ?? pickSchema(p.content)),
        declaredAt: level,
      };
      if (secret) out.credentialLike = true;
      if (p.in === "header" && /^(accept|content-type|authorization)$/i.test(p.name)) out.ignoredBySpec = true;
      if (p.deprecated === true) out.deprecated = true;
      if (level === "operation" && merged.has(key)) out.overrides = "path";
      merged.set(key, out);
    }
  }
  const list = [...merged.values()];
  for (const m of route.matchAll(/\{([^}]+)\}/g))
    if (!list.some((p) => p.in === "path" && p.name === m[1])) ctx.warn("undeclared_path_parameter");
  if (truncated) ctx.warn("truncated");
  return list;
}
function security(ctx, op) {
  const doc = ctx.doc;
  const source = has(op, "security") ? "operation" : has(doc, "security") ? "document" : "unspecified";
  const reqs = source === "operation" ? op.security : doc.security;
  if (source === "unspecified" || !Array.isArray(reqs)) return { source, anonymous: null, alternatives: [] };
  const schemes = isObject(doc.components?.securitySchemes) ? doc.components.securitySchemes : {};
  const alternatives = [];
  let anonymous = reqs.length === 0;
  for (const req of reqs.slice(0, 16)) {
    if (!isObject(req)) continue;
    const names = Object.keys(req);
    if (!names.length) anonymous = true;
    else
      alternatives.push(
        names.slice(0, 8).map((name) => {
          const { node: s } = has(schemes, name) ? resolve(ctx, schemes[name]) : { node: null };
          if (!isObject(s)) return ctx.warn("undeclared_security_scheme"), { type: "undeclared" };
          const type = ["apiKey", "http", "oauth2", "openIdConnect", "mutualTLS"].includes(s.type) ? s.type : "unknown";
          const out = { type, scopes: Array.isArray(req[name]) ? req[name].length : 0 };
          if (type === "http" && typeof s.scheme === "string" && /^[A-Za-z0-9-]{1,20}$/.test(s.scheme)) out.scheme = s.scheme.toLowerCase();
          if (type === "apiKey" && ["header", "query", "cookie"].includes(s.in)) out.in = s.in;
          if (type === "oauth2" && isObject(s.flows))
            out.flows = Object.keys(s.flows).filter((f) => ["implicit", "password", "clientCredentials", "authorizationCode", "deviceAuthorization"].includes(f));
          return out;
        }),
      );
  }
  return { source, anonymous, alternatives };
}
function responses(ctx, op) {
  const out = { statuses: [], success: null, errors: [], pagingHeaders: [] };
  if (!isObject(op.responses)) return out;
  const resolved = new Map();
  for (const key of Object.keys(op.responses)) {
    if (!/^([1-5](\d\d|XX)|default)$/i.test(key)) {
      ctx.warn("invalid_status");
      continue;
    }
    const status = key.toLowerCase() === "default" ? "default" : key.toUpperCase();
    out.statuses.push(status);
    resolved.set(status, resolve(ctx, op.responses[key]).node);
  }
  for (const [status, r] of resolved) {
    if (!isObject(r)) continue;
    if (isObject(r.headers))
      for (const h of Object.keys(r.headers).map(norm))
        if (pagingHeaders.includes(h) && !out.pagingHeaders.includes(h)) out.pagingHeaders.push(h);
    if (/^[45]/.test(status) || status === "default") out.errors.push({ status, body: mediaTypes(ctx, r.content).length > 0 });
  }
  // Prefer the lowest declared 2xx status that has a body.
  const success = out.statuses.filter((s) => s.startsWith("2")).sort();
  const chosen = success.find((s) => mediaTypes(ctx, resolved.get(s)?.content).length) ?? success[0];
  if (chosen) {
    const content = resolved.get(chosen)?.content,
      schema = pickSchema(content);
    out.success = { status: chosen, mediaTypes: mediaTypes(ctx, content), body: schema === undefined ? null : shape(ctx, schema) };
  }
  return out;
}
function pagination(params, res, body) {
  const names = params.filter((p) => p.name && (p.in === "query" || p.in === "header")).map((p) => norm(p.name));
  const bodyFields = (body?.schema?.fields ?? []).filter((f) =>
    !f.path.includes("[]") && Object.values(requestPaging).flat().includes(norm(f.path.split(".").at(-1))));
  for (const f of bodyFields) names.push(norm(f.path.split(".").at(-1)));
  const style = (kind) => requestPaging[kind].some((n) => names.includes(n));
  const fields = (res.success?.body?.fields ?? [])
    .filter((f) => !f.path.includes("[]") && responsePaging.includes(norm(f.path.split(".").at(-1))))
    .map((f) => f.path);
  const styles = ["cursor", "offset", "page"].filter(style);
  if (res.pagingHeaders.includes("link")) styles.push("link_header");
  if (!styles.length && style("size")) styles.push("limit_only");
  return {
    likely: styles.length > 0 || fields.length > 0 || res.pagingHeaders.length > 0,
    styles,
    requestParameters: params.filter((p) => p.name && Object.values(requestPaging).flat().includes(norm(p.name))).map((p) => p.name),
    requestBodyFields: bodyFields.map((f) => f.path),
    responseFields: fields,
    responseHeaders: res.pagingHeaders,
    basis: "Name-based heuristic over declared parameters, success body fields and headers.",
  };
}
export function analyzeApi(doc, { source } = {}) {
  if (!isObject(doc)) fail("not_openapi", "Expected an OpenAPI 3 JSON object");
  if (has(doc, "swagger")) fail("unsupported_version", "Swagger 2 is not supported. Convert it to OpenAPI 3 JSON locally.");
  const version = typeof doc.openapi === "string" && /^(3\.\d+)(\.\d+)?(-[\w.]+)?$/.exec(doc.openapi);
  if (!version) fail("unsupported_version", "Expected an openapi field with a 3.x version");
  if (!isObject(doc.paths)) fail("no_paths", "The document has no paths object");
  const counts = {};
  const ctx = { doc, remaining: LIMITS.schemaVisits, warn: (code) => count(counts, code) };
  const operations = [];
  const routes = Object.keys(doc.paths);
  if (routes.length > LIMITS.paths) ctx.warn("truncated");
  for (const route of routes.slice(0, LIMITS.paths)) {
    if (!/^\/[^?#\s]{0,511}$/.test(route) || route.includes("://") || route.startsWith("//")) {
      ctx.warn("invalid_route");
      continue;
    }
    const { node: item } = resolve(ctx, doc.paths[route]);
    if (!isObject(item)) {
      if (item !== null) ctx.warn("invalid_operation");
      continue;
    }
    for (const method of methods) {
      if (!has(item, method)) continue;
      const op = item[method];
      if (!isObject(op)) {
        ctx.warn("invalid_operation");
        continue;
      }
      if (operations.length >= LIMITS.operations) {
        ctx.warn("truncated");
        break;
      }
      const params = parameters(ctx, item.parameters, op.parameters, route);
      const res = responses(ctx, op);
      const { node: body } = op.requestBody === undefined ? { node: undefined } : resolve(ctx, op.requestBody);
      const requestBody = isObject(body)
        ? { required: body.required === true, mediaTypes: mediaTypes(ctx, body.content) }
        : null;
      const inputSchema = pickSchema(body?.content);
      if (inputSchema !== undefined) {
        const profile = shape(ctx, inputSchema);
        if (profile.type !== "unresolved") requestBody.schema = profile;
      }
      if (res.success?.body?.truncated || requestBody?.schema?.truncated) ctx.warn("truncated");
      const { pagingHeaders: _, ...publicResponses } = res;
      operations.push({
        method: method.toUpperCase(),
        route,
        ...(safeName(op.operationId) ? { operationId: op.operationId } : {}),
        deprecated: op.deprecated === true,
        parameters: params,
        requestBody,
        auth: security(ctx, op),
        responses: publicResponses,
        pagination: pagination(params, res, requestBody),
      });
    }
  }
  const authTypes = {};
  for (const op of operations) {
    if (op.auth.source === "unspecified") count(authTypes, "unspecified");
    else if (op.auth.anonymous && !op.auth.alternatives.length) count(authTypes, "none");
    for (const t of new Set(op.auth.alternatives.flat().map((a) => a.type))) count(authTypes, t);
  }
  return {
    kind: "bi-api-profile",
    schema: 1,
    offline: true,
    ...(source ? { source } : {}),
    openapi: version[1],
    servers: Array.isArray(doc.servers) ? doc.servers.length : 0,
    summary: {
      routes: routes.length,
      operations: operations.length,
      authTypes,
      likelyPaginated: operations.filter((o) => o.pagination.likely).length,
      withoutSuccessBody: operations.filter((o) => !o.responses.success?.body).length,
    },
    operations,
    warnings: Object.entries(counts).map(([code, n]) => ({ code, count: n, message: apiWarnings[code] })),
    assumptions: [
      "Routes are relative to a server base that is not reported. Server URLs, examples, descriptions, defaults and credential names are omitted.",
      "Declared security describes what the document states. It does not show that any caller has permission.",
      "The document may omit operations, fields, limits or error cases. Verify completeness against real responses.",
      "Pagination detection is heuristic. Confirm limits and termination with the API owner.",
      "No remote source or external reference was contacted.",
    ],
    limits: LIMITS,
  };
}
export function analyzeApiFile(file) {
  const { value, source } = readLocalJson(file);
  return analyzeApi(value, { source });
}
