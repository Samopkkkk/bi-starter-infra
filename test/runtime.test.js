import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { trendSlot } from "../web/components.js";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { openWorkspace } from "../src/service.js";
import { createHandler } from "../src/http.js";
import { createProject, json, root } from "../src/project.js";
import { comparePeriods, buildInsights } from "../src/report.js";
import { timestamp } from "../src/catalog.js";

const generic = json(join(root, "packs/generic.json"));

test("generation copies only listed source files and rejects linked templates", async (t) => {
  const dir = folder(t);
  const source = join(dir, "source");
  createProject("Example", "Source", { out: source });
  writeFileSync(join(source, "packs", "unlisted.json"), "{}");
  writeFileSync(join(source, "docs", "private.md"), "Private notes");
  writeFileSync(join(source, ".env.local"), "dummy");
  const { createProject: generate } = await import(pathToFileURL(join(source, "src", "project.js")).href);
  const { path } = generate("Example", "Copy", { out: join(dir, "copy") });
  const manifest = json(join(path, "package.json"));
  assert.equal(manifest.private, true);
  for (const name of manifest.files) assert.equal(existsSync(join(path, name)), true);
  for (const name of ["packs/unlisted.json", "docs/private.md", ".env.local"])
    assert.equal(existsSync(join(path, name)), false);
  if (process.platform !== "win32") {
    const file = join(source, "docs", "analysis.md");
    unlinkSync(file);
    symlinkSync("private.md", file);
    const out = join(dir, "rejected");
    assert.throws(() => generate("Example", "Linked", { out }), /ordinary template/);
    assert.equal(existsSync(out), false);
  }
});
function pack(id, entityLabel, metric, unit, aggregate) {
  return {
    schema: 1,
    id,
    version: 1,
    entityLabel,
    metrics: [{ id: metric, label: metric, unit, aggregate }],
    views: [{ id: "summary", label: metric, metric, grain: "entity" }],
    mapping: {
      entity: "asset.id",
      timestamp: "time",
      measures: { [metric]: "reading." + metric },
    },
    sample: [0, 4, 20].map((n, i) => ({
      asset: { id: i === 2 ? "B" : "A" },
      time: "2026-11-01T0" + (5 + i) + ":00:00Z",
      reading: { [metric]: n },
    })),
  };
}
const lab = pack("lab", "Instrument", "duration", "seconds", "mean");
const energy = pack("energy", "Turbine", "production", "kWh", "sum");
const config = (p) => ({
  name: "Example",
  introduction: "Test workspace",
  timezone: "America/New_York",
  defaultMode: "preview",
  pack: p,
});
function folder(t) {
  const d = mkdtempSync(join(tmpdir(), "bi-infra-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

test("two different domain packs generate movable projects and preserve team notes", (t) => {
  const dir = folder(t),
    ids = new Set();
  for (const [p, value] of [
    [lab, 2],
    [energy, 4],
  ]) {
    const path = join(dir, p.id),
      file = join(dir, p.id + ".json"),
      id = randomUUID();
    ids.add(id);
    writeFileSync(file, JSON.stringify(p));
    const opts = { out: path, request: id, packFile: file };
    assert.equal(createProject("Example", "Description", opts).id, id);
    assert.equal(createProject("Example", "Description", opts).id, id);
    assert.throws(
      () => createProject("Changed", "Description", opts),
      /differs/,
    );
    const cli = (...args) =>
      execFileSync(process.execPath, [join(path, "bin/bi.js"), ...args], {
        cwd: path,
        encoding: "utf8",
      });
    const info = JSON.parse(cli("info"));
    assert.equal(info.id, id);
    assert.equal(info.config.pack.id, p.id);
    const svc = openWorkspace(":memory:", id, info.config);
    try {
      assert.equal(
        svc.report({ tenant: id, entities: ["A"] }, { view: "summary" }).rows[0]
          .value,
        value,
      );
    } finally {
      svc.close();
    }
    const guide = join(path, "principal_rule.md");
    appendFileSync(guide, "\nKeep this team note.\n");
    cli("guide");
    cli("guide", "--check");
    assert.match(readFileSync(guide, "utf8"), /Keep this team note/);
    writeFileSync(join(path, "config.json"), "{");
    assert.equal(JSON.parse(cli("info")).version, 1);
  }
  assert.equal(ids.size, 2);
});

test("complete snapshots, contract changes, promotion retries and rollback preserve data", (t) => {
  const id = randomUUID(),
    path = join(folder(t), "db.sqlite"),
    s = openWorkspace(path, id, config(lab));
  t.after(() => s.close());
  const actor = { tenant: id, entities: null },
    r = () => s.report(actor, { view: "summary", mode: "live" });
  const input = {
    workspace: id,
    asOf: "2026-11-01T12:00:00Z",
    records: lab.sample,
  };
  assert.equal(r().status, "unbound");
  s.importSnapshot(input);
  assert.equal(r().status, "unbound");
  s.importSnapshot(input, { publish: true });
  assert.equal(r().rows[0].value, 2);
  assert.throws(
    () =>
      s.importSnapshot(
        { ...input, records: [...input.records, input.records[0]] },
        { publish: true },
      ),
    /Duplicate/,
  );
  assert.throws(
    () =>
      s.importSnapshot(
        { ...input, workspace: randomUUID() },
        { publish: true },
      ),
    /mismatch/,
  );
  assert.equal(r().rows.length, 2);
  const token = s.stage({ ...config(energy), defaultMode: "live" }, 1);
  assert.throws(() => s.activate(1, token), /Bind data/);
  s.importSnapshot(
    { ...input, records: energy.sample },
    { publish: true, token },
  );
  assert.equal(s.activate(1, token).version, 2);
  assert.equal(s.activate(1, token).version, 2);
  assert.equal(r().unit, "kWh");
  assert.throws(() => s.stage(config(lab), 1), /changed/);
  assert.equal(s.activate(2, 1).version, 3);
  assert.equal(r().unit, "seconds");
  assert.throws(
    () => openWorkspace(path, randomUUID(), config(generic)),
    /different workspace/,
  );
});

test("hour groups distinguish repeated hours across the daylight-saving transition", (t) => {
  const p = structuredClone(lab);
  p.views[0].grain = "hour";
  const id = randomUUID(),
    s = openWorkspace(":memory:", id, config(p));
  t.after(() => s.close());
  const rows = s.report(
    { tenant: id, entities: ["A"] },
    { view: "summary" },
  ).rows;
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].period, rows[1].period);
  assert.deepEqual(rows.map((r) => r.value).sort(), [0, 4]);
});

test("report, CSV and context apply the trusted grant on every HTTP request", async (t) => {
  const id = randomUUID(),
    s = openWorkspace(":memory:", id, config(lab));
  let grant = { tenant: id, entities: ["A"] };
  const server = createServer(createHandler(s, () => grant));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    s.close();
  });
  const url = "http://127.0.0.1:" + server.address().port;
  assert.equal((await fetch(url + "/")).status, 200);
  for (const endpoint of ["report", "context", "export"]) {
    const path = url + "/api/" + endpoint + "?view=summary";
    const body = await (await fetch(path + "&entities=B")).text();
    assert.match(body, /"A"/);
    assert.doesNotMatch(body, /"B"/);
    assert.equal((await fetch(path + "&entity=B")).status, 404);
    assert.equal((await fetch(path + "&group=B")).status, 404);
    assert.equal((await fetch(path + "&group=A&group=B")).status, 404);
  }
  grant = { tenant: randomUUID(), entities: null };
  assert.equal((await fetch(url + "/api/workspace")).status, 403);
});

test("the two-input default generates an independent generic project for each customer", (t) => {
  const dir = folder(t),
    first = createProject("Customer", "A new customer", {
      out: join(dir, "one"),
    }),
    second = createProject("Customer", "A new customer", {
      out: join(dir, "two"),
    });
  assert.notEqual(first.id, second.id);
  const start = (p) =>
    openWorkspace(
      join(p.path, ".state", "workspace.sqlite"),
      p.id,
      json(join(p.path, "config.json")),
    );
  const a = start(first),
    b = start(second);
  t.after(() => {
    a.close();
    b.close();
  });
  const options = { view: "summary", mode: "live" },
    principal = (id) => ({ tenant: id, entities: null });
  a.importSnapshot(
    {
      workspace: first.id,
      asOf: "2026-01-05T12:00:00Z",
      records: [
        { group: "Example", observed_at: "2026-01-05T10:00Z", value: 5 },
      ],
    },
    { publish: true },
  );
  assert.equal(a.report(principal(first.id), options).rows[0].value, 5);
  assert.equal(b.report(principal(second.id), options).status, "unbound");
  assert.throws(() => b.report(principal(first.id), options), /unavailable/);
});

test("reviewing a draft snapshot with the active pack does not alter published reports", (t) => {
  const id = randomUUID(),
    s = openWorkspace(":memory:", id, config(lab));
  t.after(() => s.close());
  const principal = { tenant: id, entities: null },
    options = { view: "summary", mode: "live" };
  const snapshot = {
    workspace: id,
    asOf: "2026-11-01T12:00:00Z",
    records: lab.sample,
  };
  s.importSnapshot(snapshot, { publish: true });
  const token = s.stage({ ...config(lab), defaultMode: "live" }, 1);
  const revised = structuredClone(snapshot);
  revised.records[0].reading.duration = 10;
  s.importSnapshot(revised, { publish: true, token });
  assert.equal(s.report(principal, options, s.draft(token)).rows[0].value, 7);
  assert.equal(s.report(principal, options).rows[0].value, 2);
  s.activate(1, token);
  assert.equal(s.report(principal, options).rows[0].value, 7);
});

test("matched windows use the report rule across groups and a spring clock change", (t) => {
  for (const [rule, previous, current] of [
    ["sum", 61, 60], ["mean", 61 / 3, 20], ["min", 8, 6], ["max", 41, 35],
  ]) {
    const p = structuredClone(generic);
    p.metrics[0].aggregate = rule;
    p.sample = [
      ["A", "2026-03-08T01:10:00-05:00", 8],
      ["A", "2026-03-08T21:10:00-04:00", 12],
      ["B", "2026-03-08T04:59:00-04:00", 41],
      ["A", "2026-03-09T04:10:00Z", 19],
      ["A", "2026-03-09T04:20:00Z", 6],
      ["B", "2026-03-10T03:59:00Z", 35],
    ].map(([group, observed_at, value]) => ({ group, observed_at, value }));
    const tenant = randomUUID(), s = openWorkspace(":memory:", tenant, config(p));
    t.after(() => s.close());
    const actor = { tenant, entities: null };
    const filters = { view: "trend", start: "2026-03-09", end: "2026-03-09" };
    const r = s.report(actor, filters);
    assert.equal(r.total.value, current);
    assert.equal(r.comparison.previous, previous);
    assert.equal(r.comparison.current, current);
    assert.equal(r.comparison.change, current - previous);
    assert.equal(s.report(actor, { ...filters, period: filters.start }).comparison.change, null);
    s.importSnapshot({ workspace: tenant, asOf: "2026-03-10T03:59:00Z", records: p.sample }, { publish: true });
    const open = s.report(actor, { ...filters, mode: "live" });
    assert.equal(open.comparison.change, null);
    assert.equal(open.comparison.open, true);
    assert.match(open.comparison.reason, /close/);
  }
});

test("workspace metadata includes only assigned metric definitions", (t) => {
  const tenant = randomUUID(), p = structuredClone(generic);
  p.metrics.push({ id: "extra", label: "Unassigned", unit: "ms", aggregate: "mean" });
  p.views.push({ id: "durations", label: "Timing", metric: "extra", grain: "day", module: "timing" });
  p.mapping.measures.extra = "extraReading";
  p.sample[0].extraReading = 120;
  const s = openWorkspace(":memory:", tenant, config(p));
  t.after(() => s.close());
  const info = s.describe({ tenant, entities: ["A"], modules: ["reports"] });
  assert.deepEqual(info.metrics.map((m) => m.id), ["activity"]);
  assert.doesNotMatch(JSON.stringify(info), /extraReading|Unassigned|mapping|observed_at|Timing/);
  assert.deepEqual(s.describe({ tenant, entities: null, modules: [] }).metrics, []);
});

const metric = (aggregate) => ({
  id: "value",
  label: "Value",
  unit: "units",
  aggregate,
});
const daily = (entity, day, value) => ({
  entity,
  instant: day + "T12:00:00Z",
  metric: "value",
  value,
});
function compareConfig() {
  return { timezone: "America/New_York", pack: { entityLabel: "Group" } };
}

test("a two-day window compares against the two days immediately before it", () => {
  const m = metric("sum");
  const rows = [
    daily("A", "2026-01-04", 1),
    daily("A", "2026-01-05", 2),
    daily("A", "2026-01-06", 3),
    daily("A", "2026-01-07", 5),
  ];
  const result = comparePeriods(rows, m, compareConfig(), {
    start: "2026-01-06",
    end: "2026-01-07",
    entities: ["A"],
  });
  assert.equal(result.state, "ok");
  assert.equal(result.previousStart, "2026-01-04");
  assert.equal(result.previousEnd, "2026-01-05");
  assert.equal(result.days, 2);
  assert.equal(result.previous, 3);
  assert.equal(result.current, 8);
  assert.equal(result.change, 5);
  assert.ok(Math.abs(result.percent - 500 / 3) < 1e-9);
  assert.equal(result.basis, "observation-based");
  assert.deepEqual(result.observations, { current: 2, previous: 2 });
});

test("equal-length windows recompute a mean over only the values in each period", () => {
  const result = comparePeriods(
    [
      daily("A", "2026-01-01", 10),
      daily("A", "2026-01-02", 20),
      daily("A", "2026-01-03", 40),
      daily("A", "2026-01-04", 60),
    ],
    metric("mean"),
    compareConfig(),
    { start: "2026-01-03", end: "2026-01-04", entities: ["A"] },
  );
  assert.equal(result.previous, 15);
  assert.equal(result.current, 50);
  assert.equal(result.change, 35);
});

test("a window crossing the spring clock change counts local calendar days", () => {
  const m = metric("sum");
  const config = { timezone: "America/New_York", pack: { entityLabel: "Group" } };
  const rows = [
    // 12:00 on 8 March is already in daylight time (UTC-4).
    { entity: "A", instant: "2026-03-07T17:00:00Z", metric: "value", value: 1 },
    { entity: "A", instant: "2026-03-08T16:00:00Z", metric: "value", value: 2 },
    { entity: "A", instant: "2026-03-05T17:00:00Z", metric: "value", value: 3 },
    { entity: "A", instant: "2026-03-06T17:00:00Z", metric: "value", value: 4 },
  ];
  const result = comparePeriods(rows, m, config, {
    start: "2026-03-07",
    end: "2026-03-08",
    entities: ["A"],
  });
  assert.equal(result.state, "ok");
  assert.deepEqual([result.days, result.current, result.previous], [2, 3, 7]);
  assert.equal(result.previousStart, "2026-03-05");
  assert.equal(result.previousEnd, "2026-03-06");
});

test("a zero or negative baseline shows a change without a percentage", () => {
  const zero = comparePeriods(
    [daily("A", "2026-01-01", 0), daily("A", "2026-01-02", 4)],
    metric("sum"),
    compareConfig(),
    { start: "2026-01-02", end: "2026-01-02", entities: ["A"] },
  );
  assert.equal(zero.state, "ok");
  assert.equal(zero.previous, 0);
  assert.equal(zero.current, 4);
  assert.equal(zero.change, 4);
  assert.equal(zero.percent, null);
  assert.match(zero.percentReason, /baseline is zero/);

  const negative = comparePeriods(
    [daily("A", "2026-01-01", -5), daily("A", "2026-01-02", -2)],
    metric("sum"),
    compareConfig(),
    { start: "2026-01-02", end: "2026-01-02", entities: ["A"] },
  );
  assert.equal(negative.previous, -5);
  assert.equal(negative.change, 3);
  assert.equal(negative.percent, null);
  assert.match(negative.percentReason, /baseline is negative/);
});

test("an observed zero stays a measured value rather than a missing one", () => {
  const t = (...v) => ({
    metric: "value",
    observations: v.length,
    missing: 0,
    rows: v.map((value, i) => ({
      entity: "A",
      period: "2026-01-0" + (i + 1),
      value,
    })),
  });
  const data = t(0, 0);
  const insights = buildInsights({
    rows: data.rows,
    total: { observations: 2, missing: 0 },
    coverage: { get entities() { return [{ requestedDays: 2, observedDays: 2 }]; } },
    comparison: null,
    metric: metric("sum"),
    config: compareConfig(),
  });
  const zeros = insights.facts.find((f) => f.id === "zeros");
  assert.ok(zeros);
  assert.match(zeros.text, /measured 0/);
  assert.deepEqual(zeros.focus, { entity: "A", period: "2026-01-01" });
  assert(!insights.facts.some((f) => f.id === "highest"));
  const tied = buildInsights({
    rows: t(9, 9).rows, total: { observations: 2, missing: 0 },
    coverage: { entities: [] }, comparison: null,
    metric: metric("sum"), config: compareConfig(),
  });
  assert.match(tied.facts.find((f) => f.id === "highest").text, /tied at/);
});

test("sparse windows and missing values withhold a comparison with a reason", () => {
  const sparse = comparePeriods(
    [
      daily("A", "2026-01-05", 1),
      daily("A", "2026-01-06", 2),
      daily("A", "2026-01-07", 3),
    ],
    metric("sum"),
    compareConfig(),
    { start: "2026-01-06", end: "2026-01-07", entities: ["A"] },
  );
  assert.equal(sparse.state, "unavailable");
  assert.equal(sparse.change, null);
  assert.match(sparse.reason, /Incomplete daily coverage/);

  const missing = comparePeriods(
    [
      daily("A", "2026-01-05", 1),
      daily("A", "2026-01-06", 2),
      daily("B", "2026-01-06", 3),
      daily("B", "2026-01-07", 4),
    ],
    metric("sum"),
    compareConfig(),
    { start: "2026-01-06", end: "2026-01-07", entities: ["B"] },
  );
  assert.equal(missing.state, "unavailable");
  assert.match(missing.reason, /Incomplete daily coverage/);

  const nulls = comparePeriods(
    [
      daily("A", "2026-01-01", 1),
      daily("A", "2026-01-02", 2),
      daily("A", "2026-01-03", 3),
      daily("A", "2026-01-04", null),
    ],
    metric("sum"),
    compareConfig(),
    { start: "2026-01-03", end: "2026-01-04", entities: ["A"] },
  );
  assert.equal(nulls.state, "unavailable");
  assert.match(nulls.reason, /missing/);

  const empty = comparePeriods([], metric("sum"), compareConfig(), {
    start: "2026-01-06",
    end: "2026-01-07",
    entities: ["A"],
  });
  assert.equal(empty.state, "unavailable");
  assert.equal(empty.change, null);
});

test("comparison is scoped to the requested groups only", () => {
  const rows = [
    daily("A", "2026-01-01", 10),
    daily("A", "2026-01-02", 20),
    daily("B", "2026-01-01", 1000),
    daily("B", "2026-01-02", 2000),
  ];
  const scoped = comparePeriods(rows, metric("sum"), compareConfig(), {
    start: "2026-01-02",
    end: "2026-01-02",
    entities: ["A"],
  });
  assert.deepEqual(scoped.entities, ["A"]);
  assert.deepEqual([scoped.previous, scoped.current], [10, 20]);
  assert.equal(scoped.previousStart, "2026-01-01");
});

test("invalid timestamps are rejected before they shift a reporting period", () => {
  assert.equal(timestamp("2026-11-01T12:00:00Z"), "2026-11-01T12:00:00.000Z");
  assert.equal(
    timestamp("2026-11-01T08:00:00-04:00"),
    "2026-11-01T12:00:00.000Z",
  );
  for (const bad of [
    "2026-11-01T12:00:00",
    "2026-02-30T12:00:00Z",
    "2026-13-01T12:00:00Z",
    "2026-11-01 12:00:00Z",
    "2026-11-01T24:00:00Z",
    "not a date",
  ])
    assert.throws(() => timestamp(bad), /Invalid timestamp/);
});

test("a report and its context share the same insights, and each scope has its own cache", async (t) => {
  const id = randomUUID(), s = openWorkspace(":memory:", id, config(lab));
  const samples = [
    { asset: { id: "A" }, time: "2026-11-01T05:00:00Z", reading: { duration: 4 } },
    { asset: { id: "A" }, time: "2026-11-02T05:00:00Z", reading: { duration: 6 } },
    { asset: { id: "B" }, time: "2026-11-01T05:00:00Z", reading: { duration: 100 } },
    { asset: { id: "B" }, time: "2026-11-02T05:00:00Z", reading: { duration: 200 } },
  ];
  s.importSnapshot(
    { workspace: id, asOf: "2026-11-03T12:00:00Z", records: samples },
    { publish: true },
  );
  const actor = (entities) => ({ tenant: id, entities });
  const server = createServer(createHandler(s, () => actor(["A"])));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    s.close();
  });
  const url = "http://127.0.0.1:" + server.address().port;
  const filters = "view=summary&mode=live&start=2026-11-02&end=2026-11-02";
  const report = await (await fetch(url + "/api/report?" + filters)).json();
  const context = await (await fetch(url + "/api/context?" + filters)).json();
  assert.deepEqual(report.insights, context.insights);
  assert.deepEqual(report.comparison, context.comparison);
  assert.equal(report.comparison.current, 6);
  assert.equal(report.comparison.previous, 4);
  assert.ok(report.insights.length <= 6);
  assert.deepEqual(report.entities, ["A"]);
  assert.deepEqual(report.comparison.entities, ["A"]);

  // The same options under a wider grant must not read the narrow cache entry.
  const wide = s.report(actor(null), { view: "summary", mode: "live", start: "2026-11-02", end: "2026-11-02" });
  assert.equal(wide.comparison.current, 103);
  assert.notDeepEqual(wide.insights, report.insights);
});

test("incomplete or unmapped snapshots cannot replace good live data", (t) => {
  const id = randomUUID(), s = openWorkspace(":memory:", id, config(lab));
  t.after(() => s.close());
  const good = {
    workspace: id,
    asOf: "2026-11-01T12:00:00Z",
    records: lab.sample,
  };
  s.importSnapshot(good, { publish: true });
  for (const marker of [{ hasMore: true }, { paging: { next_cursor: "page2" } }, { partial: true }]) {
    assert.throws(
      () => s.importSnapshot({ ...good, complete: true, ...marker }, { publish: true }),
      /Incomplete snapshot/,
    );
  }
  assert.throws(
    () => s.importSnapshot({ ...good, complete: false }, { publish: true }),
    /Incomplete snapshot/,
  );
  assert.throws(
    () =>
      s.importSnapshot(
        { ...good, records: [{ asset: { id: "A" }, time: "2026-11-02T05:00:00Z" }] },
        { publish: true },
      ),
    /no mapped measurements/,
  );
  assert.throws(
    () => s.importSnapshot({ ...good, asOf: "2026-02-30T12:00:00Z" }, { publish: true }),
    /refresh timestamp/,
  );
  assert.equal(
    s.report({ tenant: id, entities: null }, { view: "summary", mode: "live" })
      .rows[0].value,
    2,
  );
  s.importSnapshot(
    { ...good, records: [], complete: true },
    { publish: true },
  );
  assert.equal(
    s.report({ tenant: id, entities: null }, { view: "summary", mode: "live" })
      .status,
    "no observations",
  );
});

test("trend slots preserve calendar gaps and distinguish repeated local hours", () => {
  const delta = (grain, a, b) => trendSlot(b, grain) - trendSlot(a, grain);
  assert.equal(delta("day", "2026-03-07", "2026-03-09"), 2);
  assert.equal(delta("week", "2026-03-02", "2026-03-16"), 2);
  assert.equal(delta("hour", "2026-11-01T01:00 GMT-4", "2026-11-01T01:00 GMT-5"), 1);
  assert.equal(delta("hour", "2026-03-08T01:00 GMT-5", "2026-03-08T03:00 GMT-4"), 1);
  assert.equal(delta("hour", "2026-02-02T09:00 GMT+5:30", "2026-02-02T12:00 GMT+5:30"), 3);
});
