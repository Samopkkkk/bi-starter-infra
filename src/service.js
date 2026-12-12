import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dateRange, summarize, comparePeriods, buildInsights } from "./report.js";
import { dirname } from "node:path";
import {
  check,
  validateConfig,
  normalize,
  contract,
  timestamp,
  pageSignals,
} from "./catalog.js";

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
// The host supplies tenant and entity grants from its own trusted identity adapter.
export function openWorkspace(file, tenant, initial) {
  check(
    typeof tenant === "string" &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(tenant),
    "Invalid workspace identity",
  );

  if (file !== ":memory:")
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;");
  try {
    transaction(db, () => {
      db.exec(`CREATE TABLE IF NOT EXISTS installation(id INTEGER PRIMARY KEY CHECK(id=1),tenant TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS report_cache(query TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS warm_queries(query TEXT PRIMARY KEY,hits INTEGER NOT NULL,last_seen TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS usage(at TEXT, actor TEXT, action TEXT, view TEXT, scope TEXT);
        CREATE TABLE IF NOT EXISTS releases(version INTEGER PRIMARY KEY,document TEXT NOT NULL,command TEXT UNIQUE);
        CREATE TABLE IF NOT EXISTS drafts(token TEXT PRIMARY KEY,base INTEGER NOT NULL,document TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS draft_snapshots(token TEXT PRIMARY KEY,as_of TEXT NOT NULL,records TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS snapshots(contract TEXT PRIMARY KEY,as_of TEXT NOT NULL,records TEXT NOT NULL);`);
      db.prepare("INSERT OR IGNORE INTO installation VALUES(1,?)").run(tenant);
      check(
        db.prepare("SELECT tenant FROM installation").get().tenant === tenant,
        "Database belongs to a different workspace",
        403,
      );
      if (!db.prepare("SELECT 1 FROM releases LIMIT 1").get()) {
        const config = validateConfig(
          typeof initial === "function" ? initial() : initial,
        );
        db.prepare("INSERT INTO releases VALUES(1,?,NULL)").run(
          JSON.stringify(config),
        );
      }
    });
  } catch (e) {
    db.close();
    throw e;
  }
  function release(version) {
    const row =
      version === undefined
        ? db
            .prepare("SELECT * FROM releases ORDER BY version DESC LIMIT 1")
            .get()
        : db.prepare("SELECT * FROM releases WHERE version=?").get(version);
    check(row, "Release unavailable", 404);
    return { version: row.version, config: JSON.parse(row.document) };
  }
  function draft(token) {
    const d = db.prepare("SELECT * FROM drafts WHERE token=?").get(token);
    check(d, "Draft unavailable", 404);
    return {
      token,
      version: d.base,
      base: d.base,
      config: JSON.parse(d.document),
    };
  }
  function stage(config, base) {
    validateConfig(config);
    return transaction(db, () => {
      check(release().version === base, "Release changed", 409);
      const token = randomUUID();
      db.prepare("INSERT INTO drafts VALUES(?,?,?)").run(
        token,
        base,
        JSON.stringify(config),
      );
      return token;
    });
  }
  function activate(base, selection) {
    return transaction(db, () => {
      const current = release(),
        command = JSON.stringify([base, selection]);
      if (
        current.version === base + 1 &&
        db.prepare("SELECT version FROM releases WHERE command=?").get(command)
          ?.version === current.version
      )
        return current;
      check(current.version === base, "Release changed", 409);
      const target =
        typeof selection === "number" ? release(selection) : draft(selection);
      if ("base" in target) check(target.base === base, "Stale draft", 409);
      const c = validateConfig(target.config);
      const key = contract(c.pack);
      const pending =
        target.token &&
        db
          .prepare("SELECT * FROM draft_snapshots WHERE token=?")
          .get(target.token);
      if (pending)
        db.prepare("INSERT OR REPLACE INTO snapshots VALUES(?,?,?)").run(
          key,
          pending.as_of,
          pending.records,
        );
      if (c.defaultMode === "live") {
        const snap = db
          .prepare("SELECT records FROM snapshots WHERE contract=?")
          .get(key);
        const available = new Set(
          snap ? JSON.parse(snap.records).map((r) => r.metric) : [],
        );
        check(
          c.pack.views.every((v) => available.has(v.metric)),
          "Bind data for all enabled live metrics before activation",
          422,
        );
      }
      db.prepare("INSERT INTO releases VALUES(?,?,?)").run(
        base + 1,
        JSON.stringify(c),
        command,
      );
      db.prepare(
        "DELETE FROM draft_snapshots WHERE token IN (SELECT token FROM drafts WHERE base<=?)",
      ).run(base);
      db.exec("DELETE FROM report_cache");
      return release();
    });
  }
  function importSnapshot(input, { publish = false, token } = {}) {
    check(input?.workspace === tenant, "Snapshot workspace mismatch", 403);
    check(
      typeof input.asOf === "string",
      "Missing refresh timestamp",
    );
    const asOf = timestamp(input.asOf, "refresh timestamp");
    check(
      (input.complete === undefined || input.complete === true) && !pageSignals(input).indicatesMoreData,
      "Incomplete snapshot. Verify every page before importing.",
      422,
    );
    if (token !== undefined) check(typeof token === "string" && token.trim(), "Missing draft token");
    return transaction(db, () => {
      const item = token ? draft(token) : release();
      if (token) check(item.base === release().version, "Stale draft", 409);
      const config = item.config,
        rows = normalize(config.pack, input.records),
        k = contract(config.pack);
      // An explicitly confirmed empty snapshot can clear a binding. A bad
      // field mapping must never masquerade as a successful empty read.
      check(
        rows.length > 0 || (input.records.length === 0 && input.complete === true),
        "Snapshot contains no mapped measurements",
        422,
      );
      if (publish)
        db.prepare(
          token
            ? "INSERT OR REPLACE INTO draft_snapshots VALUES(?,?,?)"
            : "INSERT OR REPLACE INTO snapshots VALUES(?,?,?)",
        ).run(
          token ?? k,
          asOf,
          JSON.stringify(rows),
        );
      if (publish && !token) {
        db.exec("DELETE FROM report_cache");
      }
      return { published: publish, observations: rows.length };
    });
  }
  function clock(principal, setting) {
    authorize(principal);
    check(principal.admin === true, "Administrator access required", 403);
    check(["12h", "24h"].includes(setting), "Invalid time display");
    db.prepare("INSERT OR REPLACE INTO settings VALUES('clock',?)").run(
      setting,
    );
    return { clock: setting };
  }
  function authorize(principal) {
    check(
      principal?.tenant === tenant &&
        (principal.entities === null || Array.isArray(principal.entities)),
      "Workspace unavailable",
      403,
    );
  }
  function allowedView(principal, view) {
    return (
      principal.modules === undefined ||
      principal.modules === null ||
      (Array.isArray(principal.modules) &&
        principal.modules.includes(view.module ?? "reports"))
    );
  }
  function buildReport(
    principal,
    { view, mode, entity, start, end, entityList, period, detail = false } = {},
    candidate,
  ) {
    authorize(principal);
    const { config, version } = candidate ?? release(),
      v = config.pack.views.find((r) => r.id === view);
    check(v && allowedView(principal, v), "Unknown report", 404);
    check(!detail || principal.evidence === true, "Evidence unavailable", 403);
    dateRange(start, end);
    const metric = config.pack.metrics.find((m) => m.id === v.metric);
    if (period !== undefined)
      check(
        typeof period === "string" && period.length <= 120,
        "Invalid period",
      );

    mode = mode ?? config.defaultMode;
    check(mode === "live" || mode === "preview", "Unknown source mode");
    const scope =
      principal.entities === null ? null : new Set(principal.entities);
    if (entity && scope) check(scope.has(entity), "Entity unavailable", 404);
    if (entityList !== undefined) {
      check(
        Array.isArray(entityList) &&
          entityList.length > 0 &&
          entityList.length <= 1000 &&
          entityList.every(
            (s) =>
              typeof s === "string" && s.length > 0 && (!scope || scope.has(s)),
          ),
        "Entity unavailable",
        404,
      );
    }
    const requested = entityList ? new Set(entityList) : null;
    const query = JSON.stringify([
      "report-v2.1",
      version,
      v.id,
      mode,
      entity,
      start,
      end,
      period,
      detail,
      requested ? [...requested].sort() : null,
      scope ? [...scope].sort() : null,
    ]);
    if (!candidate) {
      const hit = db
        .prepare("SELECT payload FROM report_cache WHERE query=?")
        .get(query);
      if (hit) return JSON.parse(hit.payload);
    }
    let rows,
      asOf = null,
      status;
    if (mode === "preview") {
      rows = normalize(config.pack, config.pack.sample);
      status = "synthetic";
    } else {
      const pending =
        candidate?.token &&
        db
          .prepare("SELECT * FROM draft_snapshots WHERE token=?")
          .get(candidate.token);
      const snap =
        pending ??
        db
          .prepare("SELECT * FROM snapshots WHERE contract=?")
          .get(contract(config.pack));
      rows = snap ? JSON.parse(snap.records) : [];
      asOf = snap?.as_of ?? null;
      status = snap ? "bound" : "unbound";
    }
    const authorized = rows.filter(
      (r) => (!scope || scope.has(r.entity)) && r.metric === metric.id,
    );
    const entities = [...new Set(authorized.map(row => row.entity))].sort();
    const selected = authorized.filter(
      (r) =>
        (!entity || entity === r.entity) &&
        (!requested || requested.has(r.entity)),
    );
    const selectedEntities = entity
      ? [entity]
      : (requested ? [...requested].sort() : scope ? [...scope].sort() : entities);
    const times = new Map();
    const data = summarize(
      selected,
      metric,
      v,
      config,
      {
        start,
        end,
        period,
        entities: selectedEntities,
      },
      detail,
      times,
    );
    const comparison = comparePeriods(selected, metric, config, {
      start,
      end,
      entities: selectedEntities,
      asOf,
      period,
      detail,
      times,
    });
    const analysis = buildInsights({
      rows: data.rows,
      total: data.total,
      coverage: data.coverage,
      comparison,
      metric,
      config,
    });
    if (status === "bound" && !data.rows.length) status = "no observations";
    const response = {
      version,
      view: v.id,
      title: v.label,
      metric: v.metric,
      unit: config.pack.metrics.find((m) => m.id === v.metric).unit,
      entityLabel: config.pack.entityLabel,
      timezone: config.timezone,
      mode,
      status,
      asOf,
      ...data,
      entities,
      comparison: analysis.comparison,
      insights: analysis.facts,
      filters: {
        start: start ?? null,
        end: end ?? null,
        entity: entity ?? null,
        entities: entityList ?? null,
        period: period ?? null,
      },
      module: v.module ?? "reports",
      grain: v.grain,
      definition: metric.definition ?? metric.aggregate + " of " + metric.label,
      source: metric.source ?? config.pack.id,
      population: metric.population ?? config.pack.entityLabel,
      sourceGrain: metric.sourceGrain ?? "entity and instant",
      rule: metric.aggregate,
      timeBasis: config.entityTimezones ? "Entity local time" : config.timezone,
    };
    if (!candidate) {
      const payload = JSON.stringify(response);
      if (Buffer.byteLength(payload) < 256000) {
        db.prepare("INSERT OR REPLACE INTO report_cache VALUES(?,?)").run(
          query,
          payload,
        );
        db.exec(
          "DELETE FROM report_cache WHERE rowid IN (SELECT rowid FROM report_cache ORDER BY rowid DESC LIMIT -1 OFFSET 128)",
        );
      }
    }
    return response;
  }
  function recordUsage(principal, action, report) {
    authorize(principal);
    if (!principal.userId) return;
    const recipe = JSON.stringify({
      entities:
        principal.entities === null
          ? null
          : [...new Set(principal.entities)].sort(),
      modules: principal.modules ?? null,
      options: {
        view: report.view,
        mode: report.mode,
        entity: report.filters.entity ?? undefined,
        start: report.filters.start ?? undefined,
        end: report.filters.end ?? undefined,
        entityList: report.filters.entities ?? undefined,
        period: report.filters.period ?? undefined,
      },
    });
    db.prepare(
      "INSERT INTO warm_queries VALUES(?,1,?) ON CONFLICT(query) DO UPDATE SET hits=hits+1,last_seen=excluded.last_seen",
    ).run(recipe, new Date().toISOString());
    db.exec(
      "DELETE FROM warm_queries WHERE rowid IN (SELECT rowid FROM warm_queries ORDER BY last_seen DESC LIMIT -1 OFFSET 256)",
    );
    db.prepare("INSERT INTO usage VALUES(?,?,?,?,?)").run(
      new Date().toISOString(),
      String(principal.userId),
      action,
      report.view,
      JSON.stringify(report.filters),
    );
    db.exec(
      "DELETE FROM usage WHERE rowid IN (SELECT rowid FROM usage ORDER BY rowid DESC LIMIT -1 OFFSET 10000)",
    );
  }
  function usage(principal) {
    authorize(principal);
    check(principal.admin === true, "Administrator access required", 403);
    return db
      .prepare(
        "SELECT at,actor,action,view,scope FROM usage ORDER BY rowid DESC LIMIT 1000",
      )
      .all();
  }
  function describe(principal) {
    authorize(principal);
    const { version, config } = release();
    const views = config.pack.views.filter((v) => allowedView(principal, v));
    const used = new Set(views.map((v) => v.metric));
    return {
      version,
      name: config.name,
      introduction: config.introduction,
      admin: principal.admin === true,
      presentation: {
        ...config.presentation,
        clock:
          db.prepare("SELECT value FROM settings WHERE name='clock'").get()
            ?.value ??
          config.presentation?.clock ??
          "12h",
      },
      evidence: principal.evidence === true,
      views,
      // Expose the meaning of assigned metrics without disclosing the pack,
      // connector mapping, synthetic rows, or metadata for other modules.
      metrics: config.pack.metrics.filter((m) => used.has(m.id)).map((m) => ({
        id: m.id,
        label: m.label,
        unit: m.unit,
        aggregate: m.aggregate,
        definition: m.definition ?? m.aggregate + " of " + m.label,
        population: m.population ?? config.pack.entityLabel,
        sourceGrain: m.sourceGrain ?? "entity and instant",
      })),
      timezone: config.timezone,
      entityLabel: config.pack.entityLabel,
      defaultMode: config.defaultMode,
    };
  }
  return {
    release,
    tenant,
    recordUsage,
    usage,
    clock,
    warmPopular() {
      let warmed = 0;
      for (const { query } of db
        .prepare(
          "SELECT query FROM warm_queries ORDER BY hits DESC,last_seen DESC LIMIT 16",
        )
        .all()) {
        const { entities, modules, options } = JSON.parse(query);
        if (
          release().config.pack.views.some(
            (v) => v.id === options.view && allowedView({ modules }, v),
          )
        ) {
          transaction(db, () =>
            buildReport({ tenant, entities, modules }, options),
          );
          warmed++;
        }
      }
      return warmed;
    },
    describe,
    stage,
    draft,
    activate,
    importSnapshot,
    report: (principal, options, candidate) =>
      transaction(db, () => buildReport(principal, options, candidate)),
    close: () => db.close(),
  };
}
