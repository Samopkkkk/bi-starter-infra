import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  analyzeApi,
  analyzeApiFile,
  analyzeData,
  analyzeDataFile,
  readLocalJson,
} from "../src/analysis.js";
import { normalize } from "../src/catalog.js";
import { createProject, root } from "../src/project.js";

const bin = join(root, "bin/bi.js");
const created = [];
function folder(t) {
  const d = mkdtempSync(join(tmpdir(), "bi-analysis-"));
  created.push(d);
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
after(() => {
  for (const d of created) assert.equal(existsSync(d), false, "temporary folder removed");
});
function file(dir, name, value) {
  const path = join(dir, name);
  writeFileSync(path, typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  return path;
}
function cli(cwd, args, nodeArgs = []) {
  const r = spawnSync(process.execPath, [...nodeArgs, bin, ...args], { cwd, encoding: "utf8" });
  return { status: r.status, out: r.stdout, err: r.stderr };
}
function rejects(fn, code, secret) {
  assert.throws(fn, (e) => {
    assert.equal(e.code, code);
    if (secret) assert.doesNotMatch(e.message, secret);
    return true;
  });
}

// Fictional thermohygrometer readings. Identifiers are distinctive so leaks are easy to spot.
const readings = [
  ["TH-ALPHA-01", "2026-03-07T09:00:00-05:00", 21.5, 40, ["calibrated"]],
  ["TH-ALPHA-01", "2026-03-08T09:00:00-04:00", 0, null, []],
  ["TH-BRAVO-02", "2026-03-07T09:00:00-05:00", 21.5, undefined, []],
  ["TH-BRAVO-02", "2026-03-08T14:00:00Z", 18.75, 35, []],
].map(([id, observed_at, celsius, humidity, tags], i) => ({
  reading_id: "RD-PRIVATE-" + (7731 + i),
  instrument: { id, site: "Greenhouse-Secret" },
  observed_at,
  reading: { celsius, ...(humidity === undefined ? {} : { humidity }) },
  tags,
}));
const leaks = /TH-ALPHA|TH-BRAVO|RD-PRIVATE|Greenhouse-Secret|calibrated|21\.5|18\.75/;

test("data profile maps nested readings found through a dotted records path", (t) => {
  const dir = folder(t);
  const path = file(dir, "page.json", { data: { items: readings }, paging: { next_cursor: null, has_more: false } });
  const p = analyzeDataFile(path, { records: "data.items" });
  assert.equal(p.kind, "bi-data-profile");
  assert.equal(p.offline, true);
  assert.match(p.source.sha256, /^[a-f0-9]{64}$/);
  assert.equal(p.source.bytes, readFileSync(path).length);
  assert.deepEqual(p.input.envelope, { paginationMarkers: ["paging.next_cursor", "paging.has_more"], indicatesMoreData: false });
  assert.deepEqual(p.records, { total: 4, analyzed: 4, objects: 4, nonObject: {}, duplicateRecords: 0 });
  const field = (name) => p.fields.find((f) => f.path === name);
  assert.deepEqual(field("instrument.id").types, { string: 4 });
  assert.deepEqual(field("instrument.id").distinct, { count: 2, exact: true });
  assert.equal(field("reading.celsius").zero, 1);
  assert.deepEqual(field("reading.celsius").types, { number: 3, integer: 1 });
  const humidity = field("reading.humidity");
  assert.deepEqual([humidity.present, humidity.absent, humidity.null, humidity.zero], [3, 1, 1, 0]);
  assert.deepEqual(field("observed_at").timestamps.offsets, ["-04:00", "-05:00", "Z"]);
  assert.equal(field("observed_at").timestamps.spanDays, 1);
  assert.equal(field("tags").array.maxLength, 1);
  assert.equal(field("tags[]").level, "array_item");
  assert.equal(field("tags[]").mappable, false);
  assert.deepEqual(p.keys.single, [["reading_id"]]);
  assert.ok(p.keys.pairs.some((k) => k.join() === "instrument.id,observed_at"));
  assert.deepEqual(p.mapping.draft, {
    entity: "instrument.id",
    timestamp: "observed_at",
    measures: { celsius: "reading.celsius", humidity: "reading.humidity" },
  });
  assert.equal(p.mapping.importCheck.wouldImport, true);
  assert.equal(p.mapping.importCheck.observations, 6);
  // The suggested mapping is accepted by the importer's own normalization.
  assert.equal(normalize({ mapping: p.mapping.draft }, readings).length, 6);
  assert.deepEqual(p.warnings.map((w) => w.code), ["mixed_offsets"]);
  assert.doesNotMatch(JSON.stringify(p), leaks);
});

test("snapshot envelopes, paging markers and duplicates are reported without values", () => {
  const dup = [...readings, structuredClone(readings[0])];
  const snap = analyzeData({ workspace: randomUUID(), asOf: "2026-03-09T00:00Z", complete: false, records: dup });
  assert.equal(snap.input.shape, "records");
  assert.deepEqual(snap.input.envelope.snapshot, { workspace: "uuid", asOf: "offset_timestamp", complete: "false" });
  assert.equal(snap.records.duplicateRecords, 1);
  assert.equal(snap.mapping.importCheck.duplicateMeasurement, 2);
  assert.equal(snap.mapping.importCheck.wouldImport, false);
  assert.deepEqual(snap.keys.single, []);
  const codes = snap.warnings.map((w) => w.code);
  for (const c of ["incomplete_snapshot", "more_data", "duplicate_records"]) assert.ok(codes.includes(c), c);
  const page = analyzeData({ results: readings, meta: { hasMore: true } }, { records: "results" });
  assert.equal(page.input.envelope.indicatesMoreData, true);
  const nested = analyzeData({ page: { rows: readings, hasMore: true } }, { records: "page.rows" });
  assert.equal(nested.mapping.importCheck.wouldImport, false);
  const bare = analyzeData({ workspace: "not-a-uuid", records: [] });
  assert.deepEqual(bare.input.envelope.snapshot, { workspace: "invalid", asOf: "absent", complete: "absent" });
  assert.ok(bare.warnings.some((w) => w.code === "empty_records"));
  assert.equal(bare.mapping.draft, null);
});

test("sample numbers, equivalent instants and unfinished pages are assessed conservatively", () => {
  const path = join(root, "packs/generic.json");
  const sample = analyzeDataFile(path, { records: "sample" });
  assert.deepEqual(sample.mapping.draft.measures, { value: "value" });
  assert.equal(sample.mapping.importCheck.observations, 3);
  const rows = ["2026-01-05T12:00Z", "2026-01-05T07:00-05:00"].map((time, i) =>
    ({ device: "A", time, recordId: i + 1, value: i + 1 }));
  const p = analyzeData(rows);
  assert.equal(p.fields.find((f) => f.path === "time").distinct.count, 1);
  assert.ok(!p.keys.single.some(([path]) => path === "time"));
  assert.deepEqual(p.mapping.draft.measures, { value: "value" });
  assert.equal(p.mapping.importCheck.duplicateMeasurement, 1);
  for (const extra of [{ complete: false }, { hasMore: true }, { meta: { next_cursor: "more" } }, { asOf: "bad" }]) {
    const info = analyzeData({ records: rows.slice(0, 1), ...extra });
    assert.equal(info.mapping.importCheck.wouldImport, false);
    assert.ok(info.mapping.importCheck.blockedBy.length);
  }
});

test("timestamps without offsets, epochs, numeric text and numeric groups need work first", () => {
  const rows = [1, 2, 3, 2].map((n, i) => ({
    station: n,
    local: "2026-03-0" + (i + 1) + " 08:00:00",
    day: "2026-03-0" + (i + 1),
    epoch: 1772870400 + i * 3600,
    level: String(n * 1.5),
    note: i === 3 ? 7 : "ok",
  }));
  const p = analyzeData(rows);
  const reason = (list, path) => list.find((c) => c.path === path)?.reason;
  assert.equal(reason(p.mapping.timestamp, "local"), "no_offset");
  assert.equal(reason(p.mapping.timestamp, "day"), "date_only");
  assert.equal(reason(p.mapping.timestamp, "epoch"), "epoch_seconds");
  assert.equal(reason(p.mapping.entity, "station"), "number_to_string");
  assert.equal(reason(p.mapping.measures, "level"), "numeric_text");
  assert.ok(!p.mapping.measures.some((m) => m.path === "epoch"));
  assert.deepEqual(p.mapping.missingRoles, ["timestamp"]);
  assert.equal(p.mapping.draft, null);
  assert.equal(p.mapping.importCheck, null);
  assert.deepEqual(p.fields.find((f) => f.path === "note").types, { string: 3, integer: 1 });
  const odd = analyzeData([1, "x", { "odd key": 1, __proto__x: 2 }]);
  assert.deepEqual(odd.records.nonObject, { integer: 1, string: 1 });
  assert.equal(odd.fields.find((f) => f.path === "*").mappable, false);
  assert.ok(odd.warnings.some((w) => w.code === "non_object_records"));
});

test("malformed or unsupported data input fails with codes and no file contents", (t) => {
  const dir = folder(t),
    secret = /SECRET-PAYLOAD/;
  rejects(() => analyzeDataFile(file(dir, "bad.json", '{"token":"SECRET-PAYLOAD",}')), "malformed_json", secret);
  rejects(() => analyzeDataFile(file(dir, "trail.json", '["SECRET-PAYLOAD"] x')), "malformed_json", secret);
  rejects(() => analyzeDataFile(file(dir, "empty.json", " \n")), "empty");
  rejects(() => analyzeDataFile(file(dir, "bytes.json", Buffer.from([0x5b, 0xff, 0x5d]))), "encoding");
  rejects(() => analyzeDataFile(file(dir, "deep.json", "[".repeat(65) + "]".repeat(65))), "too_deep");
  rejects(() => readLocalJson(file(dir, "big.json", JSON.stringify(readings)), 16), "too_large");
  rejects(() => analyzeDataFile(join(dir, "missing.json")), "unreadable");
  rejects(() => analyzeDataFile(dir), "not_file");
  rejects(() => analyzeDataFile("https://data.example.invalid/readings.json"), "not_local");
  rejects(() => analyzeDataFile("file:///tmp/readings.json"), "not_local");
  const nested = file(dir, "nested.json", { batch: { items: readings, token: "SECRET-PAYLOAD" } });
  assert.throws(() => analyzeDataFile(nested), (e) => e.code === "no_records" && /batch\.items/.test(e.message) && !secret.test(e.message));
  rejects(() => analyzeDataFile(nested, { records: "batch.missing" }), "records_not_found");
  rejects(() => analyzeDataFile(nested, { records: "batch.token" }), "records_not_array", secret);
  rejects(() => analyzeDataFile(nested, { records: "batch[0]" }), "usage");
  rejects(() => analyzeDataFile(nested, { records: "__proto__.x" }), "usage");
  rejects(() => analyzeData("SECRET-PAYLOAD"), "no_records", secret);
});

const reading = {
  type: "object",
  required: ["instrument", "observed_at"],
  description: "PRIVATE-NOTE about the plant",
  example: { celsius: "SECRET-EXAMPLE-VALUE" },
  properties: {
    instrument: { $ref: "#/components/schemas/Instrument" },
    observed_at: { type: "string", format: "date-time", example: "SECRET-EXAMPLE-VALUE" },
    celsius: { type: ["number", "null"], default: 12345.678 },
  },
};
const spec = {
  openapi: "3.1.0",
  info: { title: "PRIVATE-NOTE Fictional Lab", version: "1" },
  servers: [{ url: "https://api.example.invalid/v1" }],
  security: [{ bearer: [] }, { key: [] }],
  paths: {
    "/instruments/{instrumentId}/readings": {
      parameters: [
        { name: "instrumentId", in: "path", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/Limit" },
      ],
      get: {
        operationId: "listReadings",
        description: "PRIVATE-NOTE",
        parameters: [
          { name: "limit", in: "query", required: true, schema: { type: "integer", maximum: 500 } },
          { name: "cursor", in: "query", schema: { type: "string" } },
          { name: "X-Session-Token", in: "header", required: true, schema: { type: "string" }, example: "SECRET-EXAMPLE-VALUE" },
          { name: "units", in: "query", schema: { type: "array", items: { $ref: "#/components/schemas/Unit" } } },
        ],
        responses: {
          200: { $ref: "#/components/responses/ReadingPage" },
          "4XX": { content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } } },
          default: { description: "Unexpected" },
        },
      },
    },
    "/tree": {
      get: {
        security: [],
        responses: { 200: { content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } } },
      },
    },
    "/legacy/{id}": {
      post: {
        security: [{ oauth: ["read", "write"] }, {}],
        parameters: [{ name: "id", in: "path", schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/json; charset=utf-8": { schema: { $ref: "https://schemas.example.invalid/body.json" } } } },
        responses: { 201: { content: { "application/json": { schema: { $ref: "#/components/schemas/Missing" } } } }, 299: {} },
      },
    },
    "https://api.example.invalid/absolute": { get: { responses: { 200: {} } } },
    "/loop": { get: { responses: { 200: { content: { "application/json": { schema: { $ref: "#/components/schemas/A" } } } } } } },
  },
  components: {
    parameters: { Limit: { name: "limit", in: "query", schema: { type: "integer" } } },
    responses: {
      ReadingPage: {
        description: "PRIVATE-NOTE",
        headers: { Link: { schema: { type: "string" } } },
        content: { "application/json": { schema: { $ref: "#/components/schemas/ReadingPage" }, examples: { one: { value: "SECRET-EXAMPLE-VALUE" } } } },
      },
    },
    schemas: {
      Unit: { type: "string", enum: ["c", "f"] },
      Instrument: { type: "object", properties: { id: { type: "string", format: "uuid" }, "odd name": { type: "string" } } },
      Reading: reading,
      ReadingPage: {
        allOf: [
          { $ref: "#/components/schemas/Paging" },
          { type: "object", required: ["data"], properties: { data: { type: "array", items: { $ref: "#/components/schemas/Reading" } } } },
        ],
      },
      Paging: { type: "object", properties: { next_cursor: { type: ["string", "null"] }, has_more: { type: "boolean" } } },
      Problem: { type: "object", properties: { code: { type: "string" } } },
      Node: { type: "object", properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#/components/schemas/Node" } } } },
      A: { $ref: "#/components/schemas/B" },
      B: { $ref: "#/components/schemas/A" },
    },
    securitySchemes: {
      bearer: { type: "http", scheme: "Bearer", bearerFormat: "JWT", description: "PRIVATE-NOTE" },
      key: { type: "apiKey", in: "header", name: "X-Fictional-Key" },
      oauth: { type: "oauth2", flows: { clientCredentials: { tokenUrl: "https://auth.example.invalid/token", scopes: { read: "r", write: "w" } } } },
    },
  },
};

test("API profile resolves local refs, merges parameters and summarizes auth and bodies", (t) => {
  const dir = folder(t);
  const p = analyzeApiFile(file(dir, "openapi.json", spec));
  assert.equal(p.kind, "bi-api-profile");
  assert.equal(p.openapi, "3.1");
  assert.equal(p.servers, 1);
  assert.deepEqual(p.operations.map((o) => o.method + " " + o.route), [
    "GET /instruments/{instrumentId}/readings", "GET /tree", "POST /legacy/{id}", "GET /loop",
  ]);
  const [list, tree, legacy, loop] = p.operations;
  assert.equal(list.operationId, "listReadings");
  const param = (name, where = "query") => list.parameters.find((x) => x.name === name && x.in === where);
  assert.deepEqual(param("instrumentId", "path"), { name: "instrumentId", in: "path", required: true, schema: { type: "string" }, declaredAt: "path" });
  assert.deepEqual(param("limit"), { name: "limit", in: "query", required: true, schema: { type: "integer" }, declaredAt: "operation", overrides: "path" });
  assert.deepEqual(param("units").schema, { type: "array", items: { type: "string", enumValues: 2 } });
  const secret = list.parameters.find((x) => x.in === "header");
  assert.equal(secret.name, null);
  assert.equal(secret.credentialLike, true);
  assert.deepEqual(list.auth, {
    source: "document",
    anonymous: false,
    alternatives: [[{ type: "http", scopes: 0, scheme: "bearer" }], [{ type: "apiKey", scopes: 0, in: "header" }]],
  });
  assert.deepEqual(list.responses.statuses, ["200", "4XX", "default"]);
  assert.deepEqual(list.responses.errors, [{ status: "4XX", body: true }, { status: "default", body: false }]);
  const body = list.responses.success.body;
  assert.equal(list.responses.success.status, "200");
  assert.equal(body.type, "allOf");
  const fields = Object.fromEntries(body.fields.map((f) => [f.path, f]));
  assert.deepEqual(fields["data"], { path: "data", type: "array", required: true });
  assert.deepEqual(fields["data[].observed_at"], { path: "data[].observed_at", type: "string", required: true });
  assert.deepEqual(fields["data[].celsius"], { path: "data[].celsius", type: "number", required: false, nullable: true });
  assert.ok(fields["data[].instrument.id"]);
  assert.ok(!Object.keys(fields).some((k) => k.includes("odd")));
  assert.deepEqual(body.recordArrays, [{ path: "data", recordsOption: "--records data" }]);
  assert.equal(list.pagination.likely, true);
  assert.deepEqual(list.pagination.styles, ["cursor", "link_header"]);
  assert.deepEqual(list.pagination.requestParameters, ["limit", "cursor"]);
  assert.deepEqual(list.pagination.responseFields, ["next_cursor", "has_more"]);
  assert.deepEqual(tree.auth, { source: "operation", anonymous: true, alternatives: [] });
  assert.deepEqual(tree.responses.success.body.fields.map((f) => f.path), ["name", "children"]);
  assert.deepEqual(tree.responses.success.body.arrays, [{ path: "children", items: "recursive" }]);
  assert.deepEqual(legacy.auth, { source: "operation", anonymous: true, alternatives: [[{ type: "oauth2", scopes: 2, flows: ["clientCredentials"] }]] });
  assert.deepEqual(legacy.requestBody, { required: true, mediaTypes: ["application/json"] });
  assert.equal(legacy.responses.success.status, "201");
  assert.deepEqual(legacy.responses.success.body.type, "unresolved");
  assert.equal(legacy.parameters[0].required, true);
  assert.equal(loop.responses.success.body.type, "unresolved");
  assert.equal(p.summary.likelyPaginated, 1);
  assert.deepEqual(p.summary.authTypes, { http: 2, apiKey: 2, none: 1, oauth2: 1 });
  const codes = Object.fromEntries(p.warnings.map((w) => [w.code, w.count]));
  for (const c of ["external_ref", "dangling_ref", "ref_cycle", "recursive_ref", "invalid_route", "credential_parameter", "path_parameter_not_required"])
    assert.ok(codes[c] > 0, c);
  const text = JSON.stringify(p);
  assert.doesNotMatch(text, /example\.invalid|https?:|X-Fictional-Key|SECRET-EXAMPLE-VALUE|PRIVATE-NOTE|X-Session-Token|12345|JWT|tokenUrl/);
});

test("query and body paging are recognized and shared schema expansion stays bounded", () => {
  const schemas = { Leaf: { type: "object", properties: { value: { type: "number" } } } };
  let schema = { $ref: "#/components/schemas/Leaf" };
  for (let i = 0; i < 20; i++) {
    schemas["Nested" + i] = { allOf: [schema, schema, schema, schema] };
    schema = { $ref: "#/components/schemas/Nested" + i };
  }
  const p = analyzeApi({ openapi: "3.1.0", components: { schemas }, paths: {
    "/readings": { post: {
      parameters: [{ name: "pageToken", in: "query", example: "hidden-example" }],
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", properties: { limit: { type: "integer" }, offset: { type: "integer" } },
      } } } },
      responses: { 200: { content: { "application/json": { schema } } } },
    } },
  } });
  const op = p.operations[0];
  assert.deepEqual(op.pagination.styles, ["cursor", "offset"]);
  assert.deepEqual(op.pagination.requestBodyFields, ["limit", "offset"]);
  assert.equal(op.responses.success.body.truncated, true);
  assert.ok(p.warnings.some((w) => w.code === "truncated"));
  assert.doesNotMatch(JSON.stringify(p), /hidden-example/);
});

test("malformed or unsupported API documents are rejected or contained", (t) => {
  const dir = folder(t);
  rejects(() => analyzeApi({ swagger: "2.0", paths: {} }), "unsupported_version");
  rejects(() => analyzeApi({ openapi: "2.0", paths: {} }), "unsupported_version");
  rejects(() => analyzeApi({ paths: {} }), "unsupported_version");
  rejects(() => analyzeApi([]), "not_openapi");
  rejects(() => analyzeApi({ openapi: "3.0.3" }), "no_paths");
  rejects(() => analyzeApiFile(file(dir, "spec.yaml", "openapi: 3.0.0\npaths: {}\nsecret: SECRET-PAYLOAD")), "malformed_json", /SECRET-PAYLOAD/);
  const odd = analyzeApi({
    openapi: "3.0.3",
    paths: {
      "/a": { get: "nope", post: { parameters: [{ name: "q" }, { $ref: 7 }, { name: "x", in: "query" }, { name: "x", in: "query" }], responses: { teapot: {}, 204: {} } } },
      "/b/{id}": { $ref: "#/paths/~1b~1%7Bid%7D" },
      "/c/{id}": { get: { responses: {} } },
    },
  });
  assert.equal(odd.operations.length, 2);
  assert.deepEqual(odd.operations[0].responses.success, { status: "204", mediaTypes: [], body: null });
  assert.deepEqual(odd.operations[0].auth, { source: "unspecified", anonymous: null, alternatives: [] });
  const codes = Object.fromEntries(odd.warnings.map((w) => [w.code, w.count]));
  for (const c of ["invalid_operation", "invalid_parameter", "malformed_ref", "duplicate_parameter", "invalid_status", "ref_cycle", "undeclared_path_parameter"])
    assert.ok(codes[c] > 0, c);
});

test("the CLI emits JSON, rejects bad options and never opens a database for analysis", (t) => {
  const dir = folder(t);
  const data = file(dir, "readings.json", readings),
    api = file(dir, "openapi.json", spec);
  // A project marker without config proves analysis runs before any workspace is opened.
  writeFileSync(join(dir, "project.json"), JSON.stringify({ schema: 1, id: randomUUID() }));
  const ok = cli(dir, ["analyze-data", data]);
  assert.equal(ok.status, 0, ok.err);
  assert.equal(JSON.parse(ok.out).mapping.draft.entity, "instrument.id");
  assert.doesNotMatch(ok.out, leaks);
  const apiOut = cli(dir, ["analyze-api", api]);
  assert.equal(apiOut.status, 0, apiOut.err);
  assert.equal(JSON.parse(apiOut.out).operations.length, 4);
  const bad = cli(dir, ["analyze-data", file(dir, "bad.json", '{"a":"SECRET-PAYLOAD"')]);
  assert.equal(bad.status, 1);
  assert.equal(bad.out, "");
  assert.equal(JSON.parse(bad.err).error.code, "malformed_json");
  assert.doesNotMatch(bad.err, /SECRET-PAYLOAD/);
  for (const [args, message, code] of [
    [["analyze-data", data, "--records"], /--records needs a value/, "usage"],
    [["analyze-data", data, "--records", "a", "--records", "b"], /Repeated option --records/, "usage"],
    [["analyze-data"], /expects 1 argument/, "usage"],
    [["analyze-api", api, "--records", "x"], /Unknown option --records/, "usage"],
    [["analyze-api", api, "--project", dir], /Unknown option --project/, "usage"],
    [["analyze-data", data, "--records=data"], /--option VALUE/, "usage"],
  ]) {
    const r = cli(dir, args);
    assert.equal(r.status, 1, args.join(" "));
    const e = JSON.parse(r.err).error;
    assert.match(e.message, message);
    assert.equal(e.code, code);
  }
  for (const [args, message] of [
    [["import", "snapshot.json", "--draft"], /--draft needs a value/],
    [["import", "snapshot.json", "--draft", "--publish"], /--draft needs a value/],
    [["import", "snapshot.json", "--draft", ""], /--draft needs a value/],
    [["import", "snapshot.json", "--publish", "--publish"], /Repeated option --publish/],
    [["import", "snapshot.json", "--token", "x"], /Unknown option --token/],
    [["import"], /expects 1 argument/],
    [["stage", "config.json"], /requires --base/],
    [["stage", "config.json", "--base"], /--base needs a value/],
    [["activate", "token", "--base", "one"], /positive integer/],
    [["rollback", "latest", "--base", "2"], /REVISION must be a positive integer/],
    [["info", "--verbose"], /Unknown option --verbose/],
    [["info", "extra"], /expects 0 arguments/],
    [["start", "--port"], /--port needs a value/],
    [["create", "Only name"], /expects 2 arguments/],
    [["frobnicate"], /Unknown command/],
  ]) {
    const r = cli(dir, args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.err, message);
  }
  for (const args of [["--help"], ["help"], ["analyze-api", "--help"], ["import", "--draft", "--help"]]) {
    const r = cli(dir, args);
    assert.equal(r.status, 0);
    assert.match(r.out, /analyze-data FILE \[--records PATH\] \| analyze-api FILE/);
    assert.match(r.out, /import SNAPSHOT \[--draft TOKEN\] \[--publish\]/);
  }
  assert.equal(existsSync(join(dir, ".state")), false);
});

test("a generated project runs analysis from its own bin without creating state", (t) => {
  const dir = folder(t);
  const project = createProject("Example Lab", "Fictional instrument readings", { out: join(dir, "lab") });
  const data = file(dir, "readings.json", { workspace: project.id, asOf: "2026-03-09T00:00Z", complete: true, records: readings });
  const r = spawnSync(process.execPath, [join(project.path, "bin/bi.js"), "analyze-data", data], { cwd: project.path, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).input.envelope.snapshot, { workspace: "uuid", asOf: "offset_timestamp", complete: "true" });
  assert.equal(existsSync(join(project.path, ".state")), false);
});

test("analysis is offline: no network modules and no network calls under a blocking guard", (t) => {
  const source = readFileSync(join(root, "src/analysis.js"), "utf8");
  assert.doesNotMatch(source, /from "node:(net|http|https|http2|tls|dns|dgram)"|\bfetch\(|undici|WebSocket|child_process/);
  const dir = folder(t);
  const guard = file(
    dir,
    "guard.mjs",
    `import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
const block = (name) => () => { process.stderr.write("NETWORK_ATTEMPT " + name + "\\n"); throw new Error("blocked"); };
for (const [m, fns] of Object.entries({ net: ["connect", "createConnection"], tls: ["connect"], http: ["request", "get"], https: ["request", "get"], dns: ["lookup", "resolve", "resolve4", "resolve6"], dgram: ["createSocket"] }))
  for (const f of fns) require("node:" + m)[f] = block(m + "." + f);
require("node:net").Socket.prototype.connect = block("socket");
require("node:dns").promises.lookup = block("dns.promises");
globalThis.fetch = block("fetch");
syncBuiltinESMExports();`,
  );
  const nodeArgs = ["--import", pathToFileURL(guard).href];
  const probe = spawnSync(process.execPath, [...nodeArgs, "-e", "fetch('http://127.0.0.1:9/')"], { encoding: "utf8" });
  assert.match(probe.stderr, /NETWORK_ATTEMPT fetch/, "guard is active");
  const page = file(dir, "page.json", { data: { items: readings }, links: { next: "https://data.example.invalid/page/2" } });
  for (const args of [["analyze-api", file(dir, "openapi.json", spec)], ["analyze-data", page, "--records", "data.items"]]) {
    const r = cli(dir, args, nodeArgs);
    assert.equal(r.status, 0, r.err);
    assert.doesNotMatch(r.err, /NETWORK_ATTEMPT/);
    assert.doesNotMatch(r.out, /example\.invalid/);
  }
  assert.equal(JSON.parse(cli(dir, ["analyze-data", page, "--records", "data.items"], nodeArgs).out).input.envelope.indicatesMoreData, true);
});
