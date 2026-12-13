# Report assistant

Use this assistant to check a synthetic report before delivery. A workspace works without it. It cannot change a report, run a query, contact the data source or publish results. The server computes every displayed figure. A configured model classifies the question and selects evidence and a suggested check.

## Start with a known result

Run one command from a **generated workspace**. The choice lasts until the process exits. Omit the flag or pass `--assistant off` to disable both the panel and the question endpoints.

```sh
npm start
npm start -- --assistant mock
npm start -- --assistant file --assistant-config "$HOME/.config/bi/provider.json"
```

- **Mock** runs offline. The simulation badge identifies a limited Chinese and English keyword matcher. It is useful for checking calculations, permissions and interactions.
- **File** uses the configured service. The panel discloses the transport. Opening it sends no request. The first question requires a working service and credential. A missing credential, rejection, time limit or invalid result produces a visible error. There is no automatic switch into simulation.
- **Connected data** closes the panel and cancels pending work. A direct request for that source is denied. Keep `pack.sample` entirely synthetic, including labels, dates and free text. The software cannot certify that a custom sample has been anonymized.

In the generic example, choose **Synthetic preview** and open **Report assistant**. Select A and set both dates to 2026-01-06. Ask “Compare periods” or “与上期比较”. Check the result of 8 against 12 on January 5. Add B and ask again. The result is 23 and the comparison is withheld because B has no prior observation. Try “Which is highest?” and use **Show row**. To change the date or group, use the page filters. The question cannot override them.

## Configure a service

An administrator supplies an absolute path outside the project to a regular JSON file. Use permissions `0600` on Unix-like systems. Protect the parent directory and keep the file out of source control. This example uses a reserved host and contains no credentials.

```json
{
  "baseUrl": "https://provider.example.invalid/v1",
  "model": "example-model",
  "apiKeyEnv": "BI_ASSISTANT_KEY",
  "reasoningEffort": "low"
}
```

Use an approved Responses-compatible service that accepts strict structured output. Replace the example URL and model. Supply the named environment variable through the server's credential manager. Never enter its value in the file, dashboard, command arguments or agent prompt. The optional effort accepts `minimal`, `low`, `medium` or `high` when supported by the chosen model. Restart to change the file. The credential is resolved at request time.

The adapter appends `/responses` once. Remote services require HTTPS. Plain HTTP is restricted to loopback for local tests. URLs containing credentials, queries or fragments and redirected requests are rejected. Each call has a 20-second timeout, a 64 KiB request limit, a 256 KiB decoded response limit and an output limit of 1,024 tokens. One turn can run at a time per handler. Stop cancels it.

**Data boundary.** A configured service receives the exact question, language, grouping grain, date bounds, group count, recent intent categories and the numerical evidence needed for selection. The application omits record rows, group names, source mappings and user identifiers from the generated context. Your question can still contain those details. Keep all questions synthetic. The client requests `store: false` and allows no tools. Check the service's own retention terms separately. The template does not read another application's login or configuration.

## Workflow for an agent

Use the [builder workflow](agent-flow.md) before enabling this panel. The builder works on authorized offline files. The panel sees only the current synthetic report and has no access to those files.

When a question needs another view, require the user to select that permitted view first. Do not blend answers across different groups, release versions or date ranges. A failed or interrupted turn supplies no evidence to the next one. The current transport uses one complete JSON answer. If a host adds streaming, commit the result only after the matching completion, recheck all referenced grants and discard incomplete fragments.

1. **Qualify the input.** Follow the [data and API workflow](analysis.md). Confirm the unit, observation key, population, timezone, authorization, pagination terminator and completeness rule. Check one group on a closed date by hand. Use artificial fixtures for assistant acceptance.
2. **Freeze the question.** Confirm the active report, permitted groups, dates and release. A short-lived ticket binds this selection to the authenticated grant. Use the page filters to change scope. A question about something else needs clarification.
3. **Plan and retrieve.** Classify a result, comparison, high or low row, coverage, definition or next check. A greeting, ambiguity or unsupported request produces no measurements. Recompute with the report engine on the server. Read the report and CSV under identical filters. Only inspect evidence with an evidence grant.
4. **Verify the arithmetic.** Compare the immediately preceding range of equal length using local calendar dates and the same groups. Check observations on every date in both windows. Missing inputs can invalidate a result. Keep a measured zero. Omit a percentage change with a nonpositive baseline. Rank the visible report rows, retain ties and show no unique peak for an all-zero selection. An observed day alone cannot establish complete upstream delivery.
5. **Validate and present.** The model selects server-issued evidence IDs and one allowed review step. The primary result and any valid comparison are required. A bad selection gets one retry using the same evidence. Reject fabricated IDs, extra prose and unsupported numbers. Recheck authorization and release before each model call and the final response. Return the result, limitations and proposed verification separately. A trend supplies no proof of cause. A reviewer decides whether to act.
6. **Test the boundaries.** Ask a follow-up after changing dates, change reports while an answer is pending, revoke a grant and simulate invalid model output. Check that answers and evidence match the current view. Verify that questions and external configuration do not appear in generated files, usage history or exports.

## Host integration

`startLocal` runs a single operator on loopback. A shared host must supply its own authentication on every request. Pass `{ assistant, origin }` as the third argument to `createHandler`. Set `origin` to the exact trusted browser origin. Supply `assistantOptions("mock")` or `assistantOptions("file", absolutePath, projectRoot)` from `src/assistant.js`. The server-side identity needs a nonempty `userId`, the matching `tenant`, allowed `entities` and `modules`, and both `demo: true` and `assistant: true`. A separate `evidence: true` grant controls raw drill-down. Never accept grants from browser input. Call `handler.close()` on shutdown.

The panel obtains a two-minute, single-use ticket at `POST /api/assistant/session` and submits one question to `POST /api/assistant`. Both require same-origin JSON and `X-Report-Assistant: 1`. Keep the body and ticket out of logs. The browser shows up to eight answers. Clear discards the browser thread. Server memory keeps at most eight successful intent categories per thread, up to 32 threads, with 30 minutes of inactivity expiry. It stores no transcript. A different grant, report, release or group selection starts a new thread. A date change discards displayed results and permits a follow-up on freshly computed values.

## Reproduce the experiment

Run `npm run experiment` with Node.js 24 or later in the starter or a generated project. It creates a temporary lab, local servers and a throwaway credential. It does not require a real account. Cleanup runs at test exit.

| Check | Expected observation |
| --- | --- |
| Two synthetic pages across a daylight-saving change | Four readings. Partial, duplicate and wrong-workspace imports fail. |
| Preview, prior day and current day | 40 to 60, up 50%. The low row is an observed 0. |
| Separately imported synthetic snapshot | Report, context, evidence and CSV yield 71. Assistant access is denied. |
| Local model fixture | One invalid citation is repaired using the original evidence. No request on startup. |
| Rollback | Revision 3 restores the original configuration. |
| Unequal sample sizes | 960 records across 16 groups and 20 days. All 24 sum, mean, minimum and maximum comparisons match independent calculations. |
| Offline profiling | OpenAPI cursor detected. The first page is flagged as incomplete. The mapping matches four nested records. |

Run `npm test` for restricted access, stale tickets, cancellation, invalid evidence and error handling. These checks measure the application contract. A real service still needs an approved trial with representative synthetic language, verified expected answers, retention review, latency and cost estimates.

## 中文验收要点

- 在生成的项目里启用离线模拟，先核对当前视图、分组、日期、时区和单位。修改筛选后再问“继续”，数字必须重新计算。
- 选择 A 组和 2026-01-06，比较结果应为 12 降至 8，下降约 33.33%。加入 B 组后当期合计为 23，因上期缺测应停止比较。检查极值能否定位到表格，并核对并列、全零、缺测和样本量。
- 只允许合成预览。外部模型会收到提问原文及汇总信息，禁止在问题中粘贴私密信息。配置错误、授权失效或额度不足时应明确报错。切换到已连接数据后面板关闭，进行中的分析中止。
- 模型只能选取已核实的证据和复核建议。涉及归因、资源调整或写入操作的决定由人复核。模拟实验可以检验计算和权限，真实模型的理解能力需另做评测。
