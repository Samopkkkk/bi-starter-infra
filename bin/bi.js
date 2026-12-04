#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createProject, refreshGuide, json, root } from "../src/project.js";
import { openWorkspace } from "../src/service.js";
import { startLocal } from "../src/http.js";
import { check } from "../src/catalog.js";
const [cmd, ...args] = process.argv.slice(2);
const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const output = (x) => console.log(JSON.stringify(x, null, 2));
const help =
  'create "Customer name" "Introduction" [--out DIRECTORY] [--pack FILE] [--request UUID]\nstart [--port PORT] | info | guide [--check]\nstage CONFIG --base N | preview TOKEN VIEW | activate TOKEN --base N | rollback REVISION --base N\nimport SNAPSHOT [--draft TOKEN] [--publish]\nwarm [--mode live] [--start DATE --end DATE]';
async function main() {
  if (!cmd || cmd === "--help" || cmd === "help" || args.includes("--help")) {
    console.log(help);
    return;
  }
  if (cmd === "create") {
    check(
      !existsSync(join(root, "project.json")),
      "Run create from the infrastructure repository.",
    );
    output(
      createProject(args[0], args[1], {
        out: opt("--out"),
        request: opt("--request"),
        packFile: opt("--pack"),
      }),
    );
    return;
  }
  const folder = resolve(opt("--project") ?? (existsSync(join(process.cwd(), "project.json")) ? process.cwd() : root));
  if (!existsSync(join(folder, "project.json"))) {
    if (cmd === "guide") {
      refreshGuide(
        folder,
        { pack: json(join(folder, "packs/generic.json")) },
        args.includes("--check"),
      );
      return;
    }
    throw Error(
      'Create a customer project first using npm run create -- "Customer name" "Introduction".',
    );
  }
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
          args.includes("--check"),
        );
        break;
      case "stage":
        output({ token: service.stage(json(args[0]), Number(opt("--base"))) });
        break;
      case "preview": {
        const d = service.draft(args[0]);
        output(
          service.report({ tenant: id, entities: null }, { view: args[1] }, d),
        );
        break;
      }
      case "activate":
      case "rollback": {
        const r = service.activate(
          Number(opt("--base")),
          cmd === "activate" ? args[0] : Number(args[0]),
        );
        refreshGuide(folder, r.config);
        output({ version: r.version });
        break;
      }
      case "import":
        output(
          service.importSnapshot(json(args[0]), {
            publish: args.includes("--publish"),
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
        const server = startLocal(service, id, port);
        serving = true;
        server.on("listening", () =>
          console.log("Open http://127.0.0.1:" + server.address().port + "/"),
        );
        server.once("error", (e) => {
          console.error(e.message);
          service.close();
          process.exitCode = 1;
        });
        const stop = () => server.close(() => service.close());
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        break;
      }
      default:
        throw Error(help);
    }
  } finally {
    if (!serving) service.close();
  }
}
try {
  await main();
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
