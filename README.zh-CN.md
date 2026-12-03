<div align="center">
<picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo/wordmark-dark.svg"><img width="300" alt="LoreFerry" src="docs/assets/logo/wordmark-light.svg"></picture>

# LoreFerry Community Edition

**少一点配置，多一点知识。**

知渡 · 简单、快速、面向业务人员的 AI 知识库。

[English](README.md) · [简体中文](README.zh-CN.md)

<img alt="Apache License 2.0" src="https://img.shields.io/badge/license-Apache_2.0-0D9488"> <img alt="Docker Compose" src="https://img.shields.io/badge/Docker-Compose-0D9488"> <img alt="Local candidate 0.1.0-beta.2" src="https://img.shields.io/badge/local_candidate-0.1.0--beta.2-334155"> <img alt="MCP Streamable HTTP" src="https://img.shields.io/badge/MCP-Streamable_HTTP-0D9488">

</div>

[![真实工作台首页](docs/assets/screenshots/02-dashboard.png)](docs/assets/screenshots/02-dashboard.png)

**本地候选版 0.1.0-beta.2。** 已完成公共源构建、全新部署和真实模型验收。解析镜像与数据库镜像仍有安全审查项，GitHub 和 GHCR 公开发布暂缓。[验收数据与发布决定](docs/zh-CN/release-notes.md)

## 为什么选择 LoreFerry？

研究人员可以上传一张扫描记录表，用自然语言查找数值，再回到原页核对。外部 AI 客户端也可以在授权范围内取得同样的证据。创建知识库只需填写名称，上传后由系统选择解析、分块和排序策略。

| 从知识库开始 | 回到原文核对 | 把知识提供给 Agent |
| --- | --- | --- |
| 模型配置一次，上传后直接查看索引状态。 | 查看原文片段、文件名、版本和可用页码。 | 创建只读令牌，选择客户端可检索的知识库。 |

## 产品展示

使用 Chrome 以 1440 × 960 采集，演示资料为合成现场记录。文档、OCR、索引、原页和 MCP 调用均来自真实服务，模型请求使用标明身份的确定性演示适配器。点击缩略图可查看原图。

<table>
<tr>
<td width="33%"><a href="docs/assets/screenshots/01-login.png"><img src="docs/assets/screenshots/01-login.png" alt="账号初始化"></a><br>账号初始化</td>
<td width="33%"><a href="docs/assets/screenshots/02-dashboard.png"><img src="docs/assets/screenshots/02-dashboard.png" alt="工作台首页"></a><br>工作台首页</td>
<td width="33%"><a href="docs/assets/screenshots/03-knowledge-bases.png"><img src="docs/assets/screenshots/03-knowledge-bases.png" alt="知识库管理"></a><br>知识库管理</td>
</tr>
<tr>
<td width="33%"><a href="docs/assets/screenshots/04-document-management.png"><img src="docs/assets/screenshots/04-document-management.png" alt="分类及文档"></a><br>分类及文档</td>
<td width="33%"><a href="docs/assets/screenshots/05-document-ingestion.png"><img src="docs/assets/screenshots/05-document-ingestion.png" alt="上传与索引"></a><br>上传与索引</td>
<td width="33%"><a href="docs/assets/screenshots/06-pdf-ocr.png"><img src="docs/assets/screenshots/06-pdf-ocr.png" alt="OCR 解析结果"></a><br>OCR 解析结果</td>
</tr>
<tr>
<td width="33%"><a href="docs/assets/screenshots/07-retrieval.png"><img src="docs/assets/screenshots/07-retrieval.png" alt="知识检索"></a><br>知识检索</td>
<td width="33%"><a href="docs/assets/screenshots/08-evidence-tracking.png"><img src="docs/assets/screenshots/08-evidence-tracking.png" alt="证据与原页"></a><br>证据与原页</td>
<td width="33%"><a href="docs/assets/screenshots/09-mcp-management.png"><img src="docs/assets/screenshots/09-mcp-management.png" alt="MCP 接入"></a><br>MCP 接入</td>
</tr>
</table>

## 快速启动

在 Linux x86-64 上进入候选版本源码目录。Docker Compose 从公开来源构建四个镜像并拉取 MongoDB。模型准备脚本逐个校验 OCR 文件。

```sh
./scripts/init-env.sh
./scripts/build-images.sh
./scripts/prepare-models.sh
./scripts/start.sh
docker compose ps
```

打开 **http://127.0.0.1:4280**。创建账号 → 配置并测试对话及向量模型 → 创建知识库 → 上传文件 → 检索 → 核对原文。查看日志使用 `docker compose logs --tail 100 web parser`，停止服务使用 `docker compose stop`。

## 支持的文件格式

| 格式 | 上传 | 文本 | OCR | 表格 | 证据位置与限制 |
| --- | --- | --- | --- | --- | --- |
| 📄 原生 PDF | 支持 | 支持 | 复杂输入按需识别 | 结构路径使用 Docling | 物理页码、原页预览、可靠时显示定位框。简单文本路径保留段落。 |
| 📑 扫描 PDF | 支持 | 识别文本 | RapidOCR | Docling + TableFormer | 页码与可用来源坐标。已实测清晰合成扫描件，数字可与原页比对。 |
| 📝 DOCX | 支持 | Mammoth | — | 基本表格行列 | 标题、章节与原文。无物理页码，合并单元格语义有限。 |
| 📘 Markdown（.md、.markdown） | 支持 | 支持 | — | GFM 管道表格 | 标题、章节与原文，无物理页码。 |
| 📃 TXT | 支持 | 支持 | — | — | 原文片段，无物理页映射。 |
| DOC、XLS/XLSX、PPT/PPTX、CSV、HTML、PNG、JPEG/JPG | 拒绝 | — | — | — | 本版本未接入。DOCX 解析器内部使用 HTML 不代表支持直接上传网页。 |

每份文件上限为 15 MiB。加密或超页数 PDF 可能解析失败。复杂 PDF 需要结构解析服务。上传成功表示文件已接收，状态变为“已索引”才表示当前版本已发布。

## 证据追踪

结果包含已发布版本、原始片段或表格和签名证据 ID。打开原文时再次校验账号及版本。有可靠坐标的 PDF 可高亮片段；DOCX 和 Markdown 使用原文及标题定位。

[![Source evidence](docs/assets/screenshots/12-beta2-evidence.png)](docs/assets/screenshots/12-beta2-evidence.png)

## 系统总体架构

React、Express 提供工作台及 API。MongoDB 保存账号所有权和文档版本，Meilisearch 与 pgvector 分别负责词法及向量召回。

![系统总体架构](docs/assets/architecture/system-architecture.svg)

## 检索处理流程

文档被解析为文本块及表格，分别建立词法索引和特定模型空间的向量索引。范围过滤、分类路由和倒数排名融合共同生成可追溯结果。

![检索处理流程](docs/assets/architecture/rag-pipeline.svg)

## PDF 与 OCR 处理流水线

PDF.js 评估整份文档的页面质量。简单原生 PDF 走文本快速路径；复杂文档进入常驻 Docling 进程，保留原生文字，在需要时调用第三方 RapidOCR 并提取表格结构。LoreFerry 负责分流、调度、缓存、版本发布及证据关联。

![PDF 与 OCR 处理流水线](docs/assets/architecture/ocr-pipeline.svg)

## 从命中结果回到来源

签名证据标识绑定账号、来源和版本，浏览器可按需读取单个物理页，并独立打开原件。

![从命中结果回到来源](docs/assets/architecture/evidence-tracking.svg)

## MCP 接入

通过三个限域工具共享知识。SDK 与 Codex CLI 实测检索及证据读取成功；Cherry Studio 已实测连接和工具发现。Claude Code、WorkBuddy 待验证。

![MCP 接入](docs/assets/architecture/mcp-architecture.svg)

[![MCP](docs/assets/screenshots/09-mcp-management.png)](docs/assets/screenshots/09-mcp-management.png)

## 模型服务与隐私

自带模型服务地址、API Key 和模型名称。适配器覆盖 OpenAI 兼容协议、通义千问、智谱及 Ollama。用户自行承担模型费用。配置外部模型时，查询、文档片段或命中证据可能离开本机。本轮未连接商业端点。 [模型配置](docs/zh-CN/model-configuration.md) · [真实截图](docs/assets/screenshots/10-model-settings.png)

## 单机实测

Ubuntu 24.04.5、i9-13980HX、约 62.5 GiB 内存。空 Docker 引擎从公共源构建并准备模型至五服务健康共 563 秒。五个镜像共占 5.887 GB，模型文件合计 416,184,353 字节。单次样本中，文本首次入库 0.46 秒，一页表格 PDF 9.91 秒，一页扫描件 9.56 秒。真实 CPU 模型的七次端到端检索耗时中位数为 15.19 秒。无关问题也可能返回候选片段。[测量口径与失败样本](docs/zh-CN/release-notes.md)

## 文档与社区

- [首次建库与检索](docs/zh-CN/knowledge-base.md)
- [环境变量](docs/zh-CN/configuration.md)
- [备份与恢复](docs/zh-CN/backup-restore.md)
- [连接 MCP 客户端](docs/zh-CN/mcp-integration.md)
- [故障排查](docs/zh-CN/troubleshooting.md)
- [候选版本说明](docs/zh-CN/release-notes.md)
- [本地交付与验收报告](docs/zh-CN/delivery.md)

[Roadmap](ROADMAP.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [许可证](LICENSE) · [Acknowledgements](NOTICE)
