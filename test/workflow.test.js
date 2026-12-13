import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createProject } from "../src/project.js";

function lab(t) {
  const home = mkdtempSync(join(tmpdir(), "bi-experiment-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { path, id } = createProject("Synthetic lab", "Reconcile four observations", { out: join(home, "lab") });
  const save = (file, data) => {
    const target = join(home, file);
    writeFileSync(target, JSON.stringify(data), { mode: 0o600 });
    return target;
  };
  const run = (...args) => spawnSync(process.execPath, ["bin/bi.js", ...args],
    { cwd: path, encoding: "utf8", timeout: 10000 });
  const cli = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout) : null;
  };
  return { path, id, save, run, cli };
}

async function start(path, flags = [], env = {}) {
  const child = spawn(process.execPath, ["bin/bi.js", "start", "--port", "0", ...flags], {
    cwd: path, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env },
  });
  const lines = createInterface({ input: child.stdout });
  const closed = once(child, "close");
  const stop = async () => {
    lines.close();
    if (child.exitCode == null) child.kill();
    await closed;
  };
  try {
    let errors = "";
    child.stderr.on("data", chunk => { errors += chunk; });
    const result = await Promise.race([once(lines, "line"), closed]);
    assert.match(String(result[0]), /^Open http:\/\/127\.0\.0\.1:\d+\/$/, errors);
    const origin = new URL(result[0].slice(5)).origin;
    const get = async route => {
      const response = await fetch(origin + "/api/" + route);
      assert.equal(response.status, 200);
      return route.startsWith("export") ? response.text() : response.json();
    };
    const post = async (suffix, body) => {
      const response = await fetch(origin + "/api/assistant" + suffix, {
        method: "POST", body: JSON.stringify(body),
        headers: { origin, "Content-Type": "application/json", "X-Report-Assistant": "1" },
      });
      return { status: response.status, ...await response.json() };
    };
    const ask = async (scope, question = "compare") => {
      const first = await post("/session", scope);
      if (first.status !== 200) return first;
      return post("", { ticket: first.ticket, question });
    };
    return { get, ask, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

// The dates span a 23-hour local day. Check calendar days with a constant
// group cohort. A zero on the second day must remain an observation.
test("generate, qualify two pages, stage, reconcile preview and connected readings, then roll back", { timeout: 30000 }, async t => {
  const { path, id, save, cli, run } = lab(t);
  const make = (group, day, count) => ({
    device: { id: group }, observed_at: "2026-03-0" + day + "T16:00:00Z", readings: { count },
  });
  const pages = [
    { page: { rows: [make("North-1", 7, 10), make("South-2", 7, 30)], next_cursor: "second" } },
    { page: { rows: [make("North-1", 8, 0), make("South-2", 8, 60)], next_cursor: null } },
  ];
  assert.equal(pages[0].page.next_cursor, "second");
  assert.equal(pages[1].page.next_cursor, null);
  const records = pages.flatMap(p => p.page.rows);
  const mapping = { entity: "device.id", timestamp: "observed_at", measures: { count: "readings.count" } };
  // Analyze the operation and actual payloads separately. A cursor by itself
  // cannot prove delivery of every record.
  const spec = {
    openapi: "3.1.0", info: { title: "Readings", version: "1" },
    paths: { "/readings": { get: {
      parameters: [{ name: "cursor", in: "query", schema: { type: "string" } }],
      responses: { 200: { description: "Page", content: { "application/json": { schema: {
        type: "object", properties: { page: { type: "object", properties: {
          rows: { type: "array", items: { type: "object" } }, next_cursor: { type: "string" },
        } } },
      } } } } },
    } } },
  };
  const schema = save("schema.json", spec);
  const api = cli("analyze-api", schema);
  const handoff = cli("agent-flow", save("first.json", pages[0]), "--api", schema,
    "--operation", "GET /readings", "--records", "page.rows");
  assert.equal(handoff.decision, "blocked");
  assert.ok(handoff.blockers.some(b => b.code === "incomplete"));
  assert.equal(api.offline, true);
  const operation = api.operations[0];
  assert.equal(operation.method, "GET");
  assert.equal(operation.route, "/readings");
  assert.ok(operation.pagination.likely);
  assert.ok(operation.pagination.requestParameters.includes("cursor"));
  const profile = page => cli("analyze-data", save("sample.json", page), "--records", "page.rows");
  const first = profile(pages[0]);
  assert.equal(first.input.envelope.indicatesMoreData, true);
  assert.equal(first.mapping.importCheck.wouldImport, false);
  const analyzed = profile({ page: { rows: records, next_cursor: null } });
  assert.equal(analyzed.records.total, 4);
  assert.equal(analyzed.mapping.importCheck.wouldImport, true);
  assert.deepEqual(analyzed.mapping.draft, mapping);
  assert.equal(profile({ page: { rows: [...records, records[0]] } }).records.duplicateRecords, 1);
  assert.doesNotMatch(JSON.stringify(analyzed), /North-1|South-2/);
  t.diagnostic("Offline API and data analysis identified the cursor, incomplete first page, field paths and duplicate.");
  const config = cli("info").config;
  const pack = {
    schema: 1, id: "lab", version: 1, entityLabel: "Device",
    metrics: [{ id: "count", label: "Readings", unit: "events", aggregate: "sum" }],
    views: [{ id: "daily", label: "Daily readings", metric: "count", grain: "day" }],
    mapping, sample: records,
  };
  const draft = save("draft.json", { ...config, timezone: "America/New_York", pack });
  const { token } = cli("stage", draft, "--base", "1");
  assert.equal(cli("preview", token, "daily").total.value, 100);
  const connected = [...records.slice(0, 3), make("South-2", 8, 71)];
  const snapshot = { workspace: id, asOf: "2026-03-09T15:00:00Z", records: connected, complete: true };
  const bind = ["--draft", token, "--publish"];
  for (const invalid of [
    { complete: false, records: pages[0].page.rows },
    { records: [...connected, connected[0]] },
    { workspace: randomUUID() },
  ]) assert.equal(run("import", save("bad.json", { ...snapshot, ...invalid }), ...bind).status, 1);
  const source = save("snapshot.json", snapshot);
  const qualified = cli("agent-flow", source, "--config", draft, "--view", "daily",
    "--scope", save("scope.json", { groups: ["North-1", "South-2"], expectedRecords: 4 }),
    "--start", "2026-03-08", "--end", "2026-03-08");
  assert.equal(qualified.decision, "ready_for_dry_run");
  assert.equal(qualified.windows.comparison, "matched");
  assert.equal(qualified.windows.groups, 2);
  t.diagnostic("Agent workflow blocked the partial page and qualified the reviewed four-record snapshot for a dry run.");
  assert.deepEqual(cli("import", source, "--draft", token), { published: false, observations: 4 });
  assert.equal(cli("import", source, ...bind).published, true);
  assert.equal(cli("info").version, 1);
  assert.equal(cli("activate", token, "--base", "1").version, 2);
  cli("guide", "--check");
  const app = await start(path, ["--assistant", "mock"]);
  try {
    const date = "2026-03-08";
    const scope = { view: "daily", version: 2, groups: [], start: date, end: date };
    for (const [mode, expected] of [["preview", 60], ["live", 71]]) {
      const q = "?" + new URLSearchParams({ mode, view: scope.view, start: date, end: date });
      const [report, context, csv, evidence] = await Promise.all(
        ["report", "context", "export", "evidence"].map(route => app.get(route + q)));
      assert.equal(report.total.value, expected);
      assert.equal(report.total.observations, 2);
      assert.deepEqual(context, report);
      assert.deepEqual(report.rows.map(r => r.value), [0, expected]);
      assert.equal(evidence.evidence.reduce((n, r) => n + r.value, 0), expected);
      const [header, ...rows] = csv.trim().split("\r\n").map(line => line.slice(1, -1).split('","'));
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map(r => r[header.indexOf("value")]), ["0", String(expected)]);
      const result = await app.ask({ ...scope, mode });
      if (mode === "preview") {
        assert.equal(result.status, 200);
        assert.deepEqual(result.facts[1].numbers, { previous: 40, current: 60, change: 20, percent: 50 });
        assert.equal(result.facts[0].numbers.value, report.total.value);
        const high = await app.ask({ ...scope, mode }, "最高值");
        assert.deepEqual(high.facts[0].focus, { entity: "South-2", period: date });
        const low = await app.ask({ ...scope, mode }, "lowest");
        assert.equal(low.facts[0].numbers.value, 0);
        const cover = await app.ask({ ...scope, mode }, "coverage");
        assert.deepEqual(cover.facts[0].numbers, { observed: 2, expected: 2, observations: 2 });
      } else {
        assert.equal(result.status, 403);
        assert.equal(result.facts, undefined);
      }
      t.diagnostic(mode + " · report, context, evidence and CSV agree on " + report.total.value +
        (mode === "preview" ? " · prior 40, +50%, low 0" : " · assistant denied"));
    }
  } finally { await app.stop(); }
  assert.equal(cli("rollback", "1", "--base", "2").version, 3);
  assert.equal(cli("info").config.pack.id, config.pack.id);
  cli("guide", "--check");
  t.diagnostic("Partial, duplicate and wrong-workspace imports rejected. Original configuration restored at revision 3.");
});

test("launch disabled, then with an external file and a local synthetic structured-response service", { timeout: 20000 }, async t => {
  const { path, save, run } = lab(t);
  for (const args of [["--assistant", "file"], ["--assistant", "mock", "--assistant-config", "invalid"],
    ["--assistant", "unknown"], ["--assistant", "off", "--assistant", "mock"]])
    assert.equal(run("start", ...args).status, 1);
  assert.equal(existsSync(join(path, ".state")), false);
  const scope = { version: 1, view: "summary", groups: ["A"], mode: "preview", start: "2026-01-06", end: "2026-01-06" };
  const off = await start(path);
  try {
    assert.equal((await off.get("workspace")).assistant, undefined);
    assert.equal((await off.ask(scope)).status, 403);
  } finally { await off.stop(); }
  const seen = [];
  const fake = randomUUID();
  const service = createServer(async (req, res) => {
    let data = "";
    for await (const part of req) data += part;
    const request = JSON.parse(data);
    seen.push({ path: req.url, authenticated: req.headers.authorization === "Bearer " + fake, request });
    const input = JSON.parse(request.input);
    const proposal = request.metadata.stage === "plan" ? { intent: "compare" }
      : { citations: input.retryInvalidSelection ? ["E1", "E2"] : ["E123"], nextCheck: "rows" };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ status: "completed", output: [
      { type: "message", content: [{ type: "output_text", text: JSON.stringify(proposal) }] },
    ] }));
  }).listen(0, "127.0.0.1");
  await once(service, "listening");
  t.after(() => new Promise(resolve => service.close(resolve)));
  const model = "test-model";
  const external = save("provider.json", {
    baseUrl: "http://127.0.0.1:" + service.address().port + "/v1",
    model, apiKeyEnv: "BI_FIXTURE_KEY",
  });
  const configured = await start(path, ["--assistant", "file", "--assistant-config", external], { BI_FIXTURE_KEY: fake });
  try {
    const { assistant } = await configured.get("workspace");
    assert.deepEqual(assistant, { label: "Report assistant", mode: "file", transport: "loopback" });
    assert.equal(seen.length, 0);
    const result = await configured.ask(scope);
    assert.equal(result.status, 200, result.error);
    assert.equal(result.corrected, true);
    assert.equal(result.facts[1].numbers.change, -4);
    assert.deepEqual(seen.map(call => call.request.metadata.stage), ["plan", "answer", "answer"]);
    assert.equal((await configured.ask({ ...scope, mode: "live" })).status, 403);
    assert.equal(seen.length, 3);
    for (const { path: route, authenticated, request } of seen) {
      assert.equal(route, "/v1/responses");
      assert.equal(authenticated, true);
      assert.equal(request.store, false);
      assert.deepEqual(request.tools, []);
      assert.equal(request.text.format.strict, true);
      assert.doesNotMatch(request.input, /"A"|observed_at|userId|tenant|apiKeyEnv/);
    }
    for (const file of ["project.json", "config.json", "principal_rule.md", ".state/workspace.sqlite"]) {
      const saved = readFileSync(join(path, file));
      for (const secret of [fake, external, model]) assert.ok(!saved.includes(secret));
    }
    t.diagnostic("Default off. Local test service received a plan and two selections. Unknown citation repaired once. No live request.");
  } finally { await configured.stop(); }
});

test("compare four aggregation rules against independent arithmetic over uneven group sizes", { timeout: 30000 }, async t => {
  const { path, cli, save } = lab(t);
  const names = Array.from({ length: 16 }, (_, i) => "G" + String(i + 1).padStart(2, "0"));
  const date = d => "2026-03-" + String(d).padStart(2, "0");
  const sample = [];
  for (let day = 1; day <= 20; day++) {
    names.forEach((group, i) => {
      // Vary observations per group so an unweighted mean of group means fails.
      for (let j = 0; j < [1, 2, 4, 5][i % 4]; j++)
        sample.push({ group, time: date(day) + "T1" + j + ":00:00Z", value: day * (i + 1) + j });
    });
  }
  assert.equal(sample.length, 960);
  const rules = ["sum", "mean", "min", "max"];
  const pack = {
    schema: 1, id: "matrix", version: 1, entityLabel: "Device", sample,
    metrics: rules.map(id => ({ id, label: id, unit: "units", aggregate: id })),
    views: rules.map(id => ({ id, label: id, metric: id, grain: "day" })),
    mapping: { entity: "group", timestamp: "time", measures: Object.fromEntries(rules.map(id => [id, "value"])) },
  };
  const config = { ...cli("info").config, timezone: "America/New_York", pack };
  const { token } = cli("stage", save("matrix.json", config), "--base", "1");
  cli("activate", token, "--base", "1");
  const app = await start(path, ["--assistant", "mock"]);
  let verified = 0;
  try {
    for (const groups of [[], ["G01"], ["G02", "G15", "G16"]]) {
      const values = (first, last) => sample.filter(r =>
        (!groups.length || groups.includes(r.group)) && r.time.slice(0, 10) >= date(first) &&
        r.time.slice(0, 10) <= date(last)).map(r => r.value);
      for (const [from, through] of [[11, 20], [8, 8]]) {
        const current = values(from, through), prior = values(2 * from - through - 1, from - 1);
        for (const view of rules) {
          const aggregate = rows => {
            if (view === "min") return Math.min(...rows);
            if (view === "max") return Math.max(...rows);
            const sum = rows.reduce((a, b) => a + b, 0);
            return view === "sum" ? sum : sum / rows.length;
          };
          const scope = { view, version: 2, groups, mode: "preview", start: date(from), end: date(through) };
          const answer = await app.ask(scope);
          assert.equal(answer.status, 200, answer.error);
          assert.equal(answer.facts[0].numbers.observations, current.length);
          const change = answer.facts[1].numbers;
          assert.equal(change.current, aggregate(current));
          assert.equal(change.previous, aggregate(prior));
          assert.equal(change.change, aggregate(current) - aggregate(prior));
          assert.ok(Math.abs(change.percent - 100 * (aggregate(current) / aggregate(prior) - 1)) < 1e-9);
          verified++;
        }
      }
    }
    const highest = await app.ask({ view: "max", version: 2, groups: [], mode: "preview", start: null, end: null }, "highest");
    assert.deepEqual(highest.facts[0].focus, { entity: "G16", period: date(20) });
    assert.equal(highest.facts[0].numbers.candidates, 320);
    assert.equal(highest.facts[0].numbers.value, 324);
    assert.equal(verified, 24);
    t.diagnostic(sample.length + " synthetic records · 16 groups · 20 days · " + verified +
      " comparisons verified. Highest of 320 rows was G16 on March 20 at 324.");
  } finally { await app.stop(); }
});
