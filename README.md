# BI Starter Infra

[简体中文](README.zh-CN.md) · [MIT license](LICENSE)

A local dashboard generator and embeddable reporting API for Node.js 24+. Create a standalone project, import your own numeric observations and explore them by group or date. Node provides the HTTP server and SQLite driver.

## Quick start

With Git, Node and npm installed:

```sh
npx --yes --package=github:Samopkkkk/bi-starter-infra bi-starter create "Example Lab" "Instrument readings" --out ./example-lab
cd example-lab
npm start
```

Open the local URL printed by the service. The synthetic preview contains three readings. In the summary, Group A totals 20 and Group B totals 15. Select a date range to apply it to the chart, table and CSV.

## Bring your own data

Run `npm run bi -- info` in the generated project to find its workspace ID. Replace the placeholder in this example and save it as snapshot.json.

```json
{"workspace":"YOUR-WORKSPACE-UUID","asOf":"2026-01-07T00:00:00Z","records":[{"group":"A","observed_at":"2026-01-06T10:00:00Z","value":15}]}
```

```sh
npm run bi -- import snapshot.json
npm run bi -- import snapshot.json --publish
```

The first command validates the snapshot. The second replaces the complete active snapshot. Select **Connected data** to read it. Workspaces store state locally in .state/. Back up that directory with the service stopped.

## Configure or embed

The [generic pack](packs/generic.json) declares field paths, units, aggregation and views. Supported aggregations are sum, mean, minimum and maximum. Supply a custom pack with `create --pack FILE`. Inside a generated project, edit config.json and use the CLI's stage, preview, activate and rollback commands. The generated maintenance guide describes the workflow.

Install with `npm install github:Samopkkkk/bi-starter-infra` to import openWorkspace from bi-starter-infra, createHandler from bi-starter-infra/http or createProject from bi-starter-infra/project. The included launcher serves a single local operator on loopback. A shared deployment must supply a trusted identity callback which grants workspace and entity access per request.

Run `npm test` from a source checkout or a generated project. Build an installable archive with `npm pack`.
