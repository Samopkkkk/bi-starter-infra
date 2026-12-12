import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { InputError } from "./catalog.js";
import { createAssistant } from "./assistant.js";
const assets = new Map([
  ["/assistant.js", ["assistant.js", "text/javascript"]],
  ["/assistant.css", ["assistant.css", "text/css"]],
  ["/", ["index.html", "text/html;charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/components.js", ["components.js", "text/javascript"]],
  ["/theme.css", ["theme.css", "text/css"]],
  ["/style.css", ["style.css", "text/css"]],
]);
function csv(result) {
  const cell = (v) => {
    let text = String(v ?? "");
    if (typeof v === "string" && /^[\s]*[=+@-]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  const headers = [
    "mode",
    "status",
    "asOf",
    "metric",
    "unit",
    "timezone",
    "entity",
    "period",
    "value",
    "observations",
    "missing",
    "numerator",
    "denominator",
    "entityTimezone",
    "start",
    "end",
    "source",
    "definition",
    "coverageBasis",
  ];
  const prefix = [
    result.mode,
    result.status,
    result.asOf,
    result.metric,
    result.unit,
    result.timezone,
  ];
  const rows = result.rows.length
    ? result.rows.map((r) => [
        ...prefix,
        r.entity,
        r.period,
        r.value,
        r.observations,
        r.missing,
        r.numerator,
        r.denominator,
        r.timezone,
        result.filters.start,
        result.filters.end,
        result.source,
        result.definition,
        result.coverage.basis,
      ])
    : [
        [
          ...prefix,
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          result.filters.start,
          result.filters.end,
          result.source,
          result.definition,
          result.coverage.basis,
        ],
      ];
  return [headers, ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
}
export function createHandler(workspace, authenticate, { assistant, origin } = {}) {
  const helper = assistant ? createAssistant(workspace, assistant) : null;
  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; object-src 'none'; frame-ancestors 'none'",
      );
      if (url.pathname === "/api/assistant/session" || url.pathname === "/api/assistant") {
        if (!helper) throw new InputError("Assistant unavailable", 403);
        res.setHeader("Content-Type", "application/json");
        return await helper.handle(req, res, authenticate,
          typeof origin === "function" ? origin() : origin, url.pathname.endsWith("/session"));
      }
      if (url.pathname === "/api/clock" && req.method === "POST") {
        const principal = await authenticate(req);
        if (
          req.headers["x-bi-clock"] !== "1" ||
          req.headers["sec-fetch-site"] === "cross-site"
        )
          throw new InputError("Trusted dashboard request required", 403);
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 128) throw new InputError("Command too large", 413);
        }
        let command;
        try {
          command = JSON.parse(body);
        } catch {
          throw new InputError("Invalid command");
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(workspace.clock(principal, command?.clock)));
        return;
      }
      if (req.method !== "GET") throw new InputError("Method unavailable", 405);
      const asset = assets.get(url.pathname);
      if (asset) {
        res.setHeader("Content-Type", asset[1]);
        res.end(readFileSync(new URL("../web/" + asset[0], import.meta.url)));
        return;
      }
      const principal = await authenticate(req);
      res.setHeader("Content-Type", "application/json");
      if (url.pathname === "/api/workspace") {
        const meta = workspace.describe(principal);
        const info = helper?.describe(principal);
        res.end(JSON.stringify(info ? { ...meta, assistant: info } : meta));
        return;
      }
      if (url.pathname === "/api/usage") {
        res.end(JSON.stringify(workspace.usage(principal)));
        return;
      }
      const actions = new Map([
        ["/api/report", "report"],
        ["/api/context", "context"],
        ["/api/export", "export"],
        ["/api/evidence", "evidence"],
      ]);
      const action = actions.get(url.pathname);
      if (!action) throw new InputError("Unknown route", 404);
      const params = url.searchParams;
      const report = workspace.report(principal, {
        view: params.get("view") ?? undefined,
        mode: params.get("mode") ?? undefined,
        entity: params.get("entity") ?? undefined,
        start: params.get("start") ?? undefined,
        end: params.get("end") ?? undefined,
        period: params.get("period") ?? undefined,
        entityList: params.has("group") ? params.getAll("group") : undefined,
        detail: action === "evidence",
      });
      workspace.recordUsage(principal, action, report);
      if (url.pathname === "/api/export") {
        res.setHeader("Content-Type", "text/csv;charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="report.csv"',
        );
        res.end(csv(report));
      } else res.end(JSON.stringify(report));
    } catch (e) {
      res.statusCode = e instanceof InputError ? e.status : 500;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: e instanceof InputError ? e.message : "Request failed",
        }),
      );
    }
  };
  return Object.assign(handler, { close: () => helper?.close() });
}
export function startLocal(workspace, tenant, port, { assistant } = {}) {
  const handler = createHandler(workspace, () => ({
    tenant,
    entities: null,
    admin: true,
    evidence: true,
    userId: "local-operator",
    demo: true,
    assistant: true,
  }), { assistant, origin: () => "http://127.0.0.1:" + server.address().port });
  const server = createServer((req, res) => {
    if (req.headers.host !== "127.0.0.1:" + server.address().port) {
      res.writeHead(403);
      res.end();
      return;
    }
    void handler(req, res);
  });
  server.stopAssistant = handler.close;
  server.once("close", handler.close);
  return server.listen(port, "127.0.0.1");
}
