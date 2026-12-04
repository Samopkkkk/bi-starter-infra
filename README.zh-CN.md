# BI Starter Infra

[English](README.md) · [MIT 许可证](LICENSE)

一个适用于 Node.js 24+ 的本地看板生成器和可嵌入报表 API。输入项目名称和简介即可生成独立项目。你可以导入自己的数值记录，按分组或日期查看。HTTP 服务和 SQLite 驱动均由 Node 提供。

## 快速开始

安装 Git、Node 和 npm 后执行：

```sh
npx --yes --package=github:Samopkkkk/bi-starter-infra bi-starter create "示例实验室" "仪器读数" --out ./example-lab
cd example-lab
npm start
```

打开终端输出的本地地址。合成预览有三条读数，A 组总计 20，B 组总计 15。选择日期范围后，图表、表格和 CSV 会使用相同的筛选条件。

## 导入自己的数据

在生成的项目中运行 `npm run bi -- info`，取得工作区 ID，替换下例占位符并保存为 snapshot.json。

```json
{"workspace":"YOUR-WORKSPACE-UUID","asOf":"2026-01-07T00:00:00Z","records":[{"group":"A","observed_at":"2026-01-06T10:00:00Z","value":15}]}
```

```sh
npm run bi -- import snapshot.json
npm run bi -- import snapshot.json --publish
```

第一条命令验证快照，第二条命令替换当前完整快照。在界面选择 **Connected data** 即可查看。工作区状态保存在本机 .state/ 目录下，备份时先停止服务。

## 配置与嵌入

[通用数据包](packs/generic.json) 定义字段路径、单位、聚合方式和视图。内置聚合包括求和、均值、最小值和最大值。生成时可通过 `create --pack FILE` 指定自己的数据包。生成后可编辑 config.json，通过 CLI 暂存、预览、激活或回滚配置，具体流程见项目自带的维护指南。

执行 `npm install github:Samopkkkk/bi-starter-infra` 后，可以从 bi-starter-infra 导入 openWorkspace，从 bi-starter-infra/http 导入 createHandler，或从 bi-starter-infra/project 导入 createProject。默认启动器供单个本地操作者使用。多人部署需要由宿主应用在每次请求中验证身份并授予工作区和实体权限。

在源码或生成项目中运行 `npm test` 执行测试，使用 `npm pack` 构建可安装的压缩包。
