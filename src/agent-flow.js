// Read-only handoff for the agent that builds a workspace. No database, HTTP,
// assistant, credential lookup or generated project is needed for this step.
import { analyzeApiFile, analyzeData, readLocalJson, LIMITS } from "./analysis.js";
import { check, InputError, label, normalize, validateConfig, validatePack } from "./catalog.js";
import { comparePeriods, dateRange, summarize } from "./report.js";

const get = (o, path) => path.split(".").reduce((v, key) =>
  v && typeof v === "object" && Object.hasOwn(v, key) ? v[key] : undefined, o);
const present = v => v !== undefined;
const rule = (code, action) => ({ code, action });

function inspectOperation(api, operation, data, mapped, stop, review) {
  const matches = api.operations.filter(op => op.method + " " + op.route === operation);
  if (matches.length !== 1) {
    stop("operation", "Select exactly one documented method and relative path from analyze-api.");
    return null;
  }
  const op = matches[0], body = op.responses.success?.body;
  const path = data.input.recordsPath ?? "";
  if (!body || body.truncated || !body.arrays.some(a => a.path === path && a.items === "object"))
    stop("record_array", "Check the success schema against the local record array path.");
  const prefix = path + "[].";
  const declared = (body?.fields ?? []).filter(f => f.path.startsWith(prefix));
  const absent = mapped.filter(p => !declared.some(f => f.path === prefix + p));
  if (absent.length)
    review("undocumented_mapping", "Confirm mapped fields absent from the response schema with the data owner.");
  let incompatible = 0;
  for (const field of declared) {
    const name = field.path.slice(prefix.length);
    const sample = data.fields.find(f => f.level === "record" && f.path === name);
    const parent = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : null;
    const eligible = parent ? (data.fields.find(f => f.path === parent)?.types?.object ?? 0) : data.records.objects;
    if (!sample) {
      if (field.required && eligible && !name.includes("[]")) incompatible++;
      continue;
    }
    if (field.conditional) continue;
    const type = field.type;
    if ((field.required && sample.present < eligible) || (sample.null && !field.nullable) ||
        (["number", "integer", "boolean", "string", "object", "array"].includes(type) &&
        Object.keys(sample.types).some(k => k !== "null" && k !== type && !(type === "number" && k === "integer"))))
      incompatible++;
  }
  if (incompatible) stop("schema_drift", "Reconcile missing required fields, nullability and data types.");
  if (op.method !== "GET" || op.deprecated)
    review("operation_review", "Confirm the operation is current and read-only before designing a connector.");
  if (declared.some(f => f.conditional || ["any", "unresolved", "recursive"].includes(f.type)))
    review("conditional_schema", "Review variant, unresolved and unconstrained response fields.");
  if (op.auth.source === "unspecified" || api.warnings.length)
    review("contract_review", "Resolve schema warnings and verify access requirements with the owner.");
  if (op.pagination.likely && data.input.envelope?.indicatesMoreData !== false)
    review("paging_end", "Verify the terminal cursor or page count and reconcile the total.");
  return {
    operation, successStatus: op.responses.success?.status ?? null,
    requiredParameters: op.parameters.filter(p => p.required).length,
    authDeclared: op.auth.source !== "unspecified", paging: op.pagination.styles,
    mappedFields: mapped.length, undocumentedFields: absent.length, conflictingFields: incompatible,
  };
}

// Keep the complete input cohort, including groups with no usable value.
// Never infer a reduced, better-looking cohort from non-null rows.
function inspectWindows(rows, records, entities, config, view, start, end, envelope, review) {
  const metric = config.pack.metrics.find(m => m.id === view.metric);
  const { asOf, complete } = envelope;
  const times = new Map();
  const report = summarize(rows, metric, view, config, { entities, start, end }, false, times);
  const c = comparePeriods(rows, metric, config, { entities, start, end, asOf, times });
  const matched = c.state === "ok" && records.every(r => get(r, config.pack.mapping.measures[metric.id]) != null);
  if (!asOf) review("day_closure", "Verify the final local date has closed at every group before using live data.");
  if (!matched)
    review(c.open ? "open_window" : "unmatched_window",
      "Withhold the change. Verify the same groups on every date in both equal-length windows.");
  const supported = Boolean(matched && asOf && complete);
  return {
    groups: entities.length, currentObservations: report.total.observations,
    currentCoveredGroups: report.coverage.entities.filter(g => g.observedDays === g.requestedDays).length,
    previousObservations: supported ? c.observations.previous : null,
    comparison: supported ? "matched" : "withheld",
    percentSupported: supported && Number.isFinite(c.percent),
    closure: !asOf ? "unverified" : c.open ? "open" : "closed",
  };
}

// An optional independent roster catches groups absent from the entire file.
// It describes expected scope. It cannot grant permission to read more data.
function readScope(file) {
  const { value, source } = readLocalJson(file);
  check(Array.isArray(value?.groups) && value.groups.length > 0 && value.groups.length <= LIMITS.records,
    "Supply a nonempty groups array in the scope file.");
  const groups = new Set(value.groups.map(g => label(g)));
  check(groups.size === value.groups.length, "Scope groups must be unique.");
  check(value.expectedRecords === undefined || (Number.isSafeInteger(value.expectedRecords) && value.expectedRecords >= 0),
    "Expected record count must be a nonnegative integer.");
  return { groups, expectedRecords: value.expectedRecords, sha256: source.sha256 };
}

export function agentFlow(file, { records: path, api, operation, pack, config, scope, view, start, end } = {}) {
  check(present(api) === present(operation), "Provide --api and --operation together.");
  check(!(pack && config), "Choose one of --pack or --config.");
  check(present(start) === present(end), "Provide both --start and --end.");
  check(!view || pack || config, "A view needs a reviewed pack or config.");
  check(!start || view, "A date window needs --view.");
  dateRange(start, end);
  const source = readLocalJson(file);
  const data = analyzeData(source.value, { records: path, source: source.source });
  const records = data.input.recordsPath ? get(source.value, data.input.recordsPath) : source.value;
  const blockers = [], reviews = [];
  const stop = (code, action) => blockers.push(rule(code, action));
  const review = (code, action) => reviews.push(rule(code, action));
  const input = data.input.envelope;
  if (input?.indicatesMoreData || input?.snapshot?.complete === "false")
    stop("incomplete", "Collect and reconcile all authorized pages before proposing a snapshot.");
  if (input?.snapshot && Object.values(input.snapshot).includes("invalid"))
    stop("envelope", "Correct the workspace, refresh timestamp or completeness marker.");
  if (!input?.indicatesMoreData && input?.snapshot?.complete !== "true")
    review("source_completeness", "Confirm all pages and counts. A sample alone cannot certify source completeness.");
  if (!data.records.total || data.records.objects !== data.records.total ||
      data.records.analyzed !== data.records.total || data.records.total > LIMITS.records)
    stop("records", "Provide a complete, non-empty array of objects within the input budget.");
  if (data.records.duplicateRecords)
    stop("duplicate_records", "Resolve repeated records against the documented observation key.");
  if (data.warnings.some(w => ["records_truncated", "field_limit", "depth_limit", "unsafe_integers"].includes(w.code)))
    stop("profile_limits", "Resolve truncation or unsafe numeric precision before mapping.");

  if (data.warnings.some(w => ["array_sample", "distinct_budget"].includes(w.code)))
    review("profile_sampling", "Confirm nested samples and distinct counts against the full contract.");
  if (input?.snapshot?.workspace === "absent")
    review("workspace", "Confirm the target workspace before preparing a dry run.");
  const proof = { data: source.source.sha256 };
  const expected = scope ? readScope(scope) : null;
  if (expected) {
    proof.scope = expected.sha256;
    if (expected.expectedRecords !== undefined && expected.expectedRecords !== data.records.total)
      stop("record_count", "Reconcile the complete record count against the independent scope file.");
  }
  let settings = null, selection = null;
  if (pack || config) {
    const contract = readLocalJson(pack ?? config);
    proof[pack ? "pack" : "config"] = contract.source.sha256;
    settings = pack
      ? { pack: validatePack(contract.value), timezone: "UTC" }
      : validateConfig(contract.value);
    if (view) {
      selection = settings.pack.views.find(v => v.id === view);
      check(selection, "Unknown report in the supplied contract.");
    }
  } else {
    review("mapping", "Review the proposed field roles, units and observation key. Supply a pack or a config.");
  }
  const mapping = settings?.pack.mapping ?? data.mapping.draft;
  const mapped = mapping ? [...new Set([mapping.entity, mapping.timestamp, ...Object.values(mapping.measures)])] : [];
  if (!mapping || mapped.some(p => !data.fields.some(f => f.mappable && f.path === p)))
    stop("missing_fields", "Map the group, timestamp and numeric inputs to fields in the sample.");
  let apiCheck = null;
  if (api) {
    const spec = analyzeApiFile(api);
    proof.api = spec.source.sha256;
    apiCheck = inspectOperation(spec, operation, data, mapped, stop, review);
  }

  let windows = null, observations = null, cohort = null;
  if (mapping && blockers.length === 0) {
    let rows;
    // Bound the expanded sample even when many measures map to each record.
    if (records.length * Object.keys(mapping.measures).length > 1_000_000)
      stop("expansion_limit", "Use a smaller bounded sample or fewer measures for qualification.");
    else {
      try {
        rows = normalize({ mapping }, records);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        stop("normalization", "Review duplicate observation keys, timestamps, group labels and measurement types.");
      }
    }
    if (rows) {
      const supplied = new Set(records.map(r => label(get(r, mapping.entity))));
      const roster = expected?.groups ?? supplied;
      const unexpected = [...supplied].filter(g => !roster.has(g)).length;
      const missing = [...roster].filter(g => !supplied.has(g)).length;
      cohort = { basis: expected ? "scope_file" : "observed_only", groups: roster.size, missing, unexpected };
      if (unexpected) stop("outside_scope", "Exclude unapproved groups and verify the source filters.");
      if (missing) review("missing_groups", "Check groups missing from the entire input with the source owner.");
      observations = rows.length;
      const seen = new Set(rows.map(r => r.metric));
      if (Object.keys(mapping.measures).some(k => !seen.has(k)))
        stop("empty_measure", "At least one mapped measure has no usable value. Check the measurement path.");
      if (observations < records.length * Object.keys(mapping.measures).length)
        review("sparse_inputs", "Verify missing values and exclusions. A blank is never a measured zero.");
      if (start && !blockers.length)
        windows = inspectWindows(rows, records, [...roster], settings, selection, start, end, {
          asOf: input?.snapshot?.asOf === "offset_timestamp" ? source.value.asOf : null,
          complete: input?.snapshot?.complete === "true",
        }, review);
    }
  }
  if (!windows && !start) review("window", "Select a report and two calendar bounds for a comparison check.");
  return {
    kind: "bi-agent-flow", schema: 1, offline: true,
    decision: blockers.length ? "blocked" : reviews.length ? "needs_review" : "ready_for_dry_run",
    proof, records: data.records.total, observations, cohort, api: apiCheck, windows, blockers, reviews,
    next: blockers.length ? "resolve_input" : reviews.length ? "review_evidence" : "dry_run",
    manualChecks: [
      "Confirm source permission, actual pagination end, declared units, exclusions and refresh lag.",
      "Reconcile one group-day independently, then compare the report, authorized evidence, context and export.",
      "Test reduced permissions, empty results, stale requests and rollback on a synthetic copy.",
    ],
  };
}
