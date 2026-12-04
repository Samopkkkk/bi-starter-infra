import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { openWorkspace } from "../src/service.js";
import { createHandler } from "../src/http.js";
import { createProject, json, root } from "../src/project.js";

const generic = json(join(root, "packs/generic.json"));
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
    asOf: "2026-11-01T12:00Z",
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
      asOf: "2026-01-05T12:00Z",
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
    asOf: "2026-11-01T12:00Z",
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
