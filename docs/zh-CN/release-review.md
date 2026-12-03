# 发布审查 · 0.1.0-beta.1

本页保留首次本地候选版的审查记录。[本轮发布审查](release-notes.md)

**公开状态**　本地候选版为 LoreFerry CE 0.1.0-beta.1。尚未创建 GitHub 仓库、公开 Release 或 GHCR 镜像，拟用仓库名为 `loreferry`。

## 权属与模型来源

权利人已于 2026-12-02 确认自有源码、改动及图形按 Apache-2.0 分发。根目录 LICENSE 收录完整许可文本。两处 LibreChat MIT 声明及上游署名保留。第三方组件和模型继续适用各自条款。迁移清单记录 98 份源文件的原始哈希。仓库排除了原 Git 历史、部署凭据、用户资料与模型权重。[许可证](../../LICENSE) · [署名](../../NOTICE) · [来源清单](../release/source-inventory.tsv)

本机 Docling Heron 和 Heron ONNX 模型卡标注 Apache-2.0，TableFormer 模型卡标注 CDLA-Permissive-2.0。三份 RapidOCR ONNX 文件的 SHA-256 与上游声明逐一吻合，模型权利归属百度及 PaddleOCR 相关权利人，上游标注 Apache-2.0。模型缓存作为单独部署输入。 [哈希清单](../release/ocr-files.tsv) · [RapidOCR 模型声明](https://github.com/RapidAI/RapidOCR/blob/main/python/MODEL_LICENSES.md) · [TableFormer 模型卡](https://huggingface.co/docling-project/docling-models)

## 依赖审计

生产 npm 锁文件初次审计为 4 个高风险包、1 个中风险包。已将 MCP SDK 升至 1.32.2、Multer 至 2.5.0、Undici 至 7.30.3、Zod 至 4.6.7、Hono Node 适配器至 2.1.11，运行镜像中的版本均已核对。2026-12-02 全新安装后复查生产锁文件，**报告 0 条漏洞**。锁文件含可选平台包共 442 项，包归档地址均为 npm 公共仓库。[Node 依赖清单](../release/node-lock-licenses.tsv)

对五服务中的系统源包版本及 Python 发行包执行 OSV 批量查询。480 条不同的软件包版本记录中，129 条匹配一条或多条公告。其中 Python 22/223、Debian 58/140、Ubuntu 38/86、Alpine 11/31。涉及 PDF 和 OCR 处理链，公开部署前需核对代码路径、修复适用风险并复测。公告可能有别名，也可能涉及产品未启用的功能；覆盖范围取决于 OSV 的数据源。 [逐包匹配结果](../release/runtime-advisories.tsv) · [Python 清单](../release/python-runtime-licenses.tsv) · [OSV 查询接口](https://google.github.io/osv.dev/post-v1-querybatch/)

## 源码及镜像

发布扫描器核验源码、素材、构建产物、可达 Git 历史及 Docker 存档的配置与分层文件，只输出命中路径和规则类型。本机未安装 Gitleaks。五个镜像共 36 处路径与规则组合命中，其中未发现旧标识或本次部署密钥。其他规则命中了上游示例、二进制内的格式标记，以及 PostgreSQL 镜像内的示例 TLS 私钥。已实查运行中的 PostgreSQL 为 SSL 关闭。正式 TLS 部署需单独配置证书和私钥。发布二进制前仍需复核镜像命中记录及各组件分发义务。[扫描器](../../scripts/release-audit.py) · [运行时审计](../../scripts/audit-runtime.py)

Web 镜像已用官方 Alpine 基础镜像和全新 npm 安装完成源码构建。预置解析镜像采用干净的最终层，排除原私有应用树。解析器在读取私有路由请求体前校验凭据，并在缓冲每个分段前校验剩余容量。常规部署仅发布 Web 回环端口。验收期间未对公网开放。

## GitHub 与镜像仓库

GitHub 连接器能够读取当前账号，拟用的新仓库在检查时不可见。本机未安装 GitHub CLI。运行时安全审查仍有待处理项，未创建 GitHub 仓库、Release 或推送 GHCR。镜像工作流设有显式发布开关。
