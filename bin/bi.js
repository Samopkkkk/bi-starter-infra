#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createProject, refreshGuide, json, root } from "../src/project.js";
import { openWorkspace } from "../src/service.js";
import { agentFlow } from "../src/agent-flow.js";
import { assistantOptions } from "../src/assistant.js";
import { startLocal } from "../src/http.js";
import { check, InputError } from "../src/catalog.js";
import { AnalysisError, analyzeApiFile, analyzeDataFile } from "../src/analysis.js";
const [cmd, ...args] = process.argv.slice(2);
const output = (x) => console.log(JSON.stringify(x, null, 2));
const help =
  'create "Customer name" "Introduction" [--out DIRECTORY] [--pack FILE] [--request UUID]\nstart [--port PORT] [--assistant off|mock|file] [--assistant-config ABSOLUTE_PATH] | info | guide [--check]\nstage CONFIG --base N | preview TOKEN VIEW | activate TOKEN --base N | rollback REVISION --base N\nimport SNAPSHOT [--draft TOKEN] [--publish]\nwarm [--mode live] [--start DATE --end DATE]\nanalyze-data FILE [--records PATH] | analyze-api FILE\nagent-flow FILE [--records PATH] [--api FILE --operation "GET /path"] [--pack FILE | --config FILE] [--scope FILE] [--view ID --start DATE --end DATE]';
// Positional count, options that take a value, flags and required options.
// Project commands also accept --project DIRECTORY.
const commands = {
  create: [2, ["--out", "--pack", "--request"]],
  start: [0, ["--port", "--assistant", "--assistant-config"]],
  info: [0],
  guide: [0, [], ["--check"]],
  stage: [1, ["--base"], [], ["--base"]],
  preview: [2],
  activate: [1, ["--base"], [], ["--base"]],
  rollback: [1, ["--base"], [], ["--base"]],
  import: [1, ["--draft"], ["--publish"]],
  warm: [0, ["--mode", "--start", "--end"]],
  "analyze-data": [1, ["--records"]],
  "analyze-api": [1],
  "agent-flow": [1, ["--records", "--api", "--operation", "--pack", "--config", "--scope", "--view", "--start", "--end"]],
};
const analysis = new Set(["analyze-data", "analyze-api", "agent-flow"]);
function usage(ok, message) {
  if (!ok) throw Object.assign(new InputError(message), { code: "usage" });
}
function parse() {
  usage(Object.hasOwn(commands, cmd), "Unknown command. Run with --help for usage.");
  const [count, values = [], flags = [], required = []] = commands[cmd];
  const valued = cmd === "create" || analysis.has(cmd) ? values : [...values, "--project"];
  const options = {},
    positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    usage(!a.includes("="), "Use --option VALUE instead of --option=VALUE");
    usage(valued.includes(a) || flags.includes(a), "Unknown option " + a.slice(0, 40) + " for " + cmd);
    usage(!Object.hasOwn(options, a), "Repeated option " + a);
    if (flags.includes(a)) options[a] = true;
    else {
      const v = args[++i];
      usage(v !== undefined && v.trim() !== "" && !v.startsWith("--"), "Option " + a + " needs a value");
      options[a] = v;
    }
  }
  for (const r of required) usage(Object.hasOwn(options, r), cmd + " requires " + r + " N");
  usage(
    positional.length === count,
    cmd + " expects " + count + " argument" + (count === 1 ? "" : "s") + ". Run with --help for usage.",
  );
  return { options, positional };
}
const revision = (v, what) => {
  usage(/^[1-9]\d{0,8}$/.test(v), what + " must be a positive integer");
  return Number(v);
};
async function main() {
  if (!cmd || cmd === "--help" || cmd === "help" || args.includes("--help")) {
    console.log(help);
    return;
  }
  const { options, positional } = parse();
  const opt = (k) => options[k];
  // Analysis reads only the supplied local files and never opens a workspace database.
  if (cmd === "agent-flow") {
    const input = Object.fromEntries(Object.entries(options).map(([k, v]) => [k.slice(2), v]));
    output(agentFlow(positional[0], input));
    return;
  }
  if (cmd === "analyze-data") {
    output(analyzeDataFile(positional[0], { records: opt("--records") }));
    return;
  }
  if (cmd === "analyze-api") {
    output(analyzeApiFile(positional[0]));
    return;
  }
  if (cmd === "create") {
    check(
      !existsSync(join(root, "project.json")),
      "Run create from the infrastructure repository.",
    );
    output(
      createProject(positional[0], positional[1], {
        out: opt("--out"),
        request: opt("--request"),
        packFile: opt("--pack"),
      }),
    );
    return;
  }
  const base = opt("--base") === undefined ? undefined : revision(opt("--base"), "--base");
  const target = cmd === "rollback" ? revision(positional[0], "REVISION") : positional[0];
  const folder = resolve(opt("--project") ?? (existsSync(join(process.cwd(), "project.json")) ? process.cwd() : root));
  if (!existsSync(join(folder, "project.json"))) {
    if (cmd === "guide") {
      refreshGuide(
        folder,
        { pack: json(join(folder, "packs/generic.json")) },
        Boolean(opt("--check")),
      );
      return;
    }
    throw Error(
      'Create a customer project first using npm run create -- "Customer name" "Introduction".',
    );
  }
  const assistant = cmd === "start"
    ? assistantOptions(opt("--assistant"), opt("--assistant-config"), folder)
    : null;
  const { id } = json(join(folder, "project.json")),
    initial = () => json(join(folder, "config.json"));
  const service = openWorkspace(
    join(folder, ".state", "workspace.sqlite"),
    id,
    initial,
  );
  let serving = false;
  try {
    switch (cmd) {
      case "warm": {
        const { config } = service.release();
        const principal = { tenant: id, entities: null };
        for (const v of config.pack.views)
          service.report(principal, {
            view: v.id,
            mode: opt("--mode") ?? config.defaultMode,
            start: opt("--start"),
            end: opt("--end"),
          });
        output({
          views: config.pack.views.length,
          popular: service.warmPopular(),
        });
        break;
      }
      case "info":
        output({ id, ...service.release() });
        break;
      case "guide":
        refreshGuide(
          folder,
          service.release().config,
          Boolean(opt("--check")),
        );
        break;
      case "stage":
        output({ token: service.stage(json(positional[0]), base) });
        break;
      case "preview": {
        const d = service.draft(positional[0]);
        output(
          service.report({ tenant: id, entities: null }, { view: positional[1] }, d),
        );
        break;
      }
      case "activate":
      case "rollback": {
        const r = service.activate(base, target);
        refreshGuide(folder, r.config);
        output({ version: r.version });
        break;
      }
      case "import":
        output(
          service.importSnapshot(json(positional[0]), {
            publish: Boolean(opt("--publish")),
            token: opt("--draft"),
          }),
        );
        break;
      case "start": {
        const port = Number(opt("--port") ?? process.env.PORT ?? 4800);
        check(
          Number.isInteger(port) && port >= 0 && port <= 65535,
          "Invalid port",
        );
        refreshGuide(folder, service.release().config);
        const server = startLocal(service, id, port, { assistant });
        serving = true;
        server.on("listening", () => {
          console.log("Open http://127.0.0.1:" + server.address().port + "/");
          if (assistant) console.log("Report assistant · synthetic preview only · " + assistant.mode);
        });
        server.once("error", (e) => {
          console.error(e.message);
          service.close();
          process.exitCode = 1;
        });
        const stop = () => {
          server.stopAssistant();
          server.close(() => service.close());
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        break;
      }
    }
  } finally {
    if (!serving) service.close();
  }
}
try {
  await main();
} catch (e) {
  // Analysis commands report errors as JSON for agents. Messages never quote file contents.
  if (analysis.has(cmd)) {
    const known = e instanceof AnalysisError || e instanceof InputError;
    console.error(
      JSON.stringify({
        error: known
          ? { code: e.code ?? "invalid_input", message: e.message }
          : { code: "failed", message: "Analysis failed" },
      }),
    );
  }
  else console.error(e.message);
  process.exitCode = 1;
}
