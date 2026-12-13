# BI Starter Infra

[English](README.md) · [MIT 许可证](LICENSE)

输入名称和简介即可生成独立看板。你可以先在本地分析 JSON 数据和 OpenAPI 文档，再按分组或日期查看自己的指标。运行环境为 Node.js 24+，使用内置 HTTP 和 SQLite，无需额外运行库或云端账号。

## 快速开始

安装 Git、Node 和 npm 后执行：

```sh
npx --yes --package=github:Samopkkkk/bi-starter-infra bi-starter create "示例实验室" "仪器读数" --out ./example-lab
cd example-lab
npm start
```

打开终端输出的本地地址。合成预览有三条读数，A 组总计 20，B 组总计 15。选择日期范围后，图表、表格和 CSV 会使用相同的筛选条件。

## 用 Agent 构建报表

先读 [Agent 工作流](docs/agent-flow.md)，里面有可直接使用的中英文任务模板。从已获授权的本地 JSON 开始，检查接口、字段映射、分页、分组和日期覆盖。在源码或生成项目中都可以运行以下合成样例。

```sh
npm run --silent flow -- packs/generic.json --records sample --pack packs/generic.json --view summary --start 2026-01-06 --end 2026-01-06
```

结果应为 `needs_review`，因为 B 组缺少上期读数，样本也没有证明源数据已完整返回。传入 `--scope 文件路径` 可按独立分组清单和可选的记录总数核对整组缺报与范围外数据。按结果中的 `decision` 决定下一步。`blocked` 需要修正输入，`ready_for_dry_run` 表示可以进行本地试导入。该命令不联网、不打开工作区数据库，也不会激活报表。

## 可选报表助手

默认关闭。在生成的项目中运行 `npm start -- --assistant mock`，打开合成预览下的 **Report assistant**。选择 A，将起止日期都设为 2026-01-06，提问“和上期比有什么变化？”。再勾选 B，检查缺测时是否暂停比较。运行 `npm run experiment` 可以复现实验。离线模式按规则选取证据。配置外部模型前请阅读[配置与验收流程](docs/assistant.md)。

## 让 Agent 分析数据和 API

先阅读[数据与 API 分析工作流](docs/analysis.md)，再在源码目录或生成的项目中运行以下命令。第一行用包内的合成样例，后两行使用你有权读取的本地 JSON 文件。

```sh
npm run --silent bi -- analyze-data packs/generic.json --records sample
npm run --silent bi -- analyze-data ../readings.json --records page.rows
npm run --silent bi -- analyze-api ../openapi.json
```

要求 Agent 交付字段字典、API 操作与分页方案、指标口径、样本对账结果和待确认项。两条分析命令都在本地运行，不请求远端服务。字段名、路径和统计结果仍可能敏感，应与原始输入一起保存在私有目录。

**试一次同范围对比。** 在预览中只选 A 组，将起止日期都设为 2026-01-06。本期为 8，前一天为 12，减少 4。再选中 B 组，因 B 组缺少 1 月 5 日的读数，系统会说明缺口并停止比较。界面用破折号显示缺数，实测为零时显示 0。

## 导入自己的数据

在生成的项目中运行 `npm run bi -- info`，取得工作区 ID，替换下例占位符并保存为 snapshot.json。

```json
{"workspace":"YOUR-WORKSPACE-UUID","asOf":"2026-01-07T00:00:00Z","records":[{"group":"A","observed_at":"2026-01-06T10:00:00Z","value":15}]}
```

```sh
npm run bi -- import snapshot.json
npm run bi -- import snapshot.json --publish
```

第一条命令验证快照，第二条命令替换当前完整快照。发布前先核对分页、范围和单位，时间戳必须带时区偏移。仍带下一页标记、声明不完整、非空但未映射出任何测量值的文件都会被拒绝。确需清空观测时，用空数组并显式设置 `"complete": true`。在界面选择 **Connected data** 即可查看。工作区状态保存在本机 .state/ 目录下，备份时先停止服务。保留上一份快照，单独回滚配置无法恢复被覆盖的数据。

## 配置与嵌入

[通用数据包](packs/generic.json) 定义字段路径、单位、聚合方式和视图。内置聚合包括求和、均值、最小值和最大值。生成时可通过 `create --pack FILE` 指定自己的数据包。生成后可编辑 config.json，通过 CLI 暂存、预览、激活或回滚配置，具体流程见项目自带的维护指南。

执行 `npm install github:Samopkkkk/bi-starter-infra` 后，可以从 bi-starter-infra 导入 openWorkspace，从 bi-starter-infra/http 导入 createHandler，或从 bi-starter-infra/project 导入 createProject。默认启动器供单个本地操作者使用。多人部署需要由宿主应用在每次请求中验证身份并授予工作区和实体权限。

## 验收与打包

通过 `GET /api/workspace` 获取授权视图和指标定义。向 `/api/report`、`/api/context` 和 `/api/export` 传入相同的 `view`、`mode`、可重复的 `group`、`start` 和 `end`。报表与上下文最多给出六条有依据的摘要，CSV 提供分组明细。查看 `/api/evidence` 还需要证据权限，每次最多返回 200 条观测和匹配总数。

对比期紧邻本期且天数相同。系统按原指标口径重新聚合，两期内每个所选分组的每个当地日期都必须有观测。接入数据后，快照刷新时间还需晚于最后一个当地日期。基期为零或负数时不计算百分比。日期有记录不能证明上游已返回全部数据，仍要核对分页和结算状态。

在源码目录和新生成的项目中分别运行 `npm test`，并在生成的项目中执行 `npm run guide -- --check`。发布生成器时，从干净的源码目录运行 `npm pack --dry-run` 核对清单，再执行 `npm pack`。打包与生成项目共用 [package.json](package.json) 文件清单。私有配置、状态和数据快照应单独存放。
