# BI Starter Infra

[简体中文](README.zh-CN.md) · [MIT license](LICENSE)

Build a local dashboard from a name and description. Profile JSON records and OpenAPI documents offline, map your own measurements, then compare groups or dates. The generator and each standalone workspace use Node.js 24+ with built-in HTTP and SQLite. No runtime dependencies or cloud account are required.

## Quick start

With Git, Node and npm installed:

```sh
npx --yes --package=github:Samopkkkk/bi-starter-infra bi-starter create "Example Lab" "Instrument readings" --out ./example-lab
cd example-lab
npm start
```

Open the local URL printed by the service. The synthetic preview contains three readings. In the summary, Group A totals 20 and Group B totals 15. Select a date range to apply it to the chart, table and CSV.

## Build a report with an agent

Start with [the agent workflow](docs/agent-flow.md) for the task prompt, evidence checks and release steps. Try the local preflight in the starter or a generated project.

```sh
npm run --silent flow -- packs/generic.json --records sample --pack packs/generic.json --view summary --start 2026-01-06 --end 2026-01-06
```

Expect `needs_review` because group B has no prior reading and the sample does not establish source closure. Use `--scope FILE` with an independent group list and optional record count to catch whole missing groups. Branch on `decision`. Resolve `blocked` before proceeding. `ready_for_dry_run` permits local validation only. The command never opens a workspace database, calls a remote service or activates a report.

## Optional Report assistant

In a generated project, run `npm start -- --assistant mock` to try the offline simulation. Open **Report assistant** in Synthetic preview and ask for the current result, highest row or previous period. Run `npm run experiment` to reproduce the synthetic checks. The assistant defaults to off. [Configuration and review](docs/assistant.md) covers optional model access and evidence limits.

## Analyze a new source with an agent

Start with the [data and API analysis workflow](docs/analysis.md). In the source checkout or generated project, run these commands on **authorized local JSON files**. The first example works with the bundled sample.

```sh
npm run --silent bi -- analyze-data packs/generic.json --records sample
npm run --silent bi -- analyze-data ../readings.json --records page.rows
npm run --silent bi -- analyze-api ../openapi.json
```

Ask the agent to return a field dictionary, an API operation and paging plan, a metric definition, a sample reconciliation and any unresolved assumptions. File analysis makes no remote calls. Field names, routes and aggregate profiles can still be sensitive. Keep them with your private inputs.

**Try a comparison.** In the preview select only A and set both dates to 2026-01-06. The total is 8, down 4 from 12 the previous day. Include B and the comparison is withheld because B has no reading on January 5. A missing value displays as an em dash. Zero is a measurement.

## Bring your own data

Run `npm run bi -- info` in the generated project to find its workspace ID. Replace the placeholder in this example and save it as snapshot.json.

```json
{"workspace":"YOUR-WORKSPACE-UUID","asOf":"2026-01-07T00:00:00Z","records":[{"group":"A","observed_at":"2026-01-06T10:00:00Z","value":15}]}
```

```sh
npm run bi -- import snapshot.json
npm run bi -- import snapshot.json --publish
```

The first command validates the snapshot. The second replaces the complete active snapshot. Verify all pages, scope and units first. Use timestamps with an offset. The importer rejects explicit incompleteness, next-page markers and nonempty input without mapped measurements. To clear a binding’s observations, supply an empty array and `"complete": true`. Select **Connected data** to read it. Workspaces store state locally in .state/. Back up that directory with the service stopped. Keep the previous snapshot. Rolling back a configuration cannot recover overwritten observations.

## Configure or embed

The [generic pack](packs/generic.json) declares field paths, units, aggregation and views. Supported aggregations are sum, mean, minimum and maximum. Supply a custom pack with `create --pack FILE`. Inside a generated project, edit config.json and use the CLI's stage, preview, activate and rollback commands. The generated maintenance guide describes the workflow.

Install with `npm install github:Samopkkkk/bi-starter-infra` to import openWorkspace from bi-starter-infra, createHandler from bi-starter-infra/http or createProject from bi-starter-infra/project. The included launcher serves a single local operator on loopback. A shared deployment must supply a trusted identity callback which grants workspace and entity access per request.

## Verify a report

Read `GET /api/workspace` for the permitted views and metric definitions. Use the same `view`, `mode`, repeated `group`, `start` and `end` parameters on `/api/report`, `/api/context` and `/api/export`. The report and context include up to six supported observations. The CSV contains the underlying grouped results. The optional `/api/evidence` view requires an evidence grant and returns at most 200 observations with the full count.

The comparison recomputes the metric for the preceding equal-length window. Each selected group must have an observation on every local date in both windows. A connected snapshot must also extend beyond the final local date. No percentage is shown for a nonpositive baseline. This checks observed days only. Verify upstream completeness separately.

Run `npm test` in the source checkout and a fresh project. Check the generated maintenance guide with `npm run guide -- --check`. To distribute the starter, run `npm pack --dry-run` and `npm pack` from a clean source checkout. The starter and the generator use the same file list in [package.json](package.json). Keep private config, state and snapshots out of that checkout.
