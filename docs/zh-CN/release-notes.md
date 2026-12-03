# LoreFerry CE 0.1.0-beta.2 发布验收

本文记录上一版 Beta.2 候选版本。请参阅 [Beta.3 发布说明](beta.3.md) 与 [本轮验收](beta.3-validation.md)。

**2026 年 12 月 3 日本地候选版。** 对目标 GitHub 账号的仓库查询返回 404。公共仓库、GitHub Release 和 GHCR 镜像均未发布。上一版本的本地标签保持原提交。本轮工作流在推送前检查发布决定并复扫实际构建出的镜像。[安全验收数据](../release/security-0.1.0-beta.2.json)

## 安全公告与分发授权

| 范围 | 候选版本实测 |
| --- | --- |
| Python 和 Node | 88 个已安装 Python 发行包在 OSV 中均无版本命中。npm 生产审计报告 0 项。Docling Slim 2.126.0 → 2.142.0、Pillow 12.3.0 → 13.0.0、pypdf 6.14.2 → 6.21.4、Starlette 0.46.2 → 1.3.1。转换器仅接收 PDF。已适配新版 OCR 接口并验证扫描件。 |
| 运行时版本 | 原基线 480 个组件版本中有 129 个命中，本轮为 320 个中的 56 个，涉及 336 个不同公告编号。按服务、软件包和公告合并 CVE 别名，单独保留发行版公告。两个版本合计 1,402 行，其中 953 行因组件移除或候选版本无命中而关闭，312 行有适用范围依据，110 行持续跟踪，27 行待审。 |
| 最终镜像 | Grype 0.122.1，漏洞库构建日期 12 月 2 日。五个全新镜像按服务、组件、版本和公告去重后共 1,004 行，473 行有适用范围依据，472 行持续跟踪，59 行待审，包含 52 行高危、1 行严重和 6 行等级未知。59 行中，扫描源标注 50 行供应商不修复、9 行尚无修复。两个工具的结果有重叠。 |
| 镜像措施 | CPU 版 PyTorch、带哈希的 wheel 和模型、固定基础镜像摘要、针对性发行版补丁。Web 最终文件系统移除 npm，检索服务移除 curl，健康检查改用固定回环地址。PostgreSQL 的 SSL 实测为 off，公共示例 TLS 私钥仍可在上游历史层看到，最终文件系统已移除。 |
| 凭据与素材 | 五个镜像的保存归档共得到 19 个路径与规则组合。已核对依赖的 PEM 格式处理、示例 JWT、文档、公共数据库示例密钥，以及 SciPy 内 HiGHS 符号名导致的误报。未匹配原产品标识或本次部署生成的凭据。截图为合成资料。使用 Gitleaks 和项目脚本复查源码、前端构建产物与 Git 历史。 |

解析镜像包含 Debian 13 的 libxml2。Debian 仍把该版本列为受 CVE-2026-6653 影响，其发行版注记认为影响较轻，修复版本位于其他发行分支。lxml wheel 使用另一份 2.14.6 库。CPython 的 XML 解析器报告 Expat 2.9.0，Debian 13 的 CVE-2026-137992 仍开放。认证、PDF 格式限制、只读非 root 工作进程及资源配额可缩小影响范围，现有调用链证据仍不足以排除所有不受信任 PDF 元数据路径。数据库镜像也有原生库待复核。因此暂缓公开发布。[Debian libxml2 记录](https://security-tracker.debian.org/tracker/CVE-2026-6653) · [Debian Expat 记录](https://security-tracker.debian.org/tracker/CVE-2026-137992)

自有源码和品牌资产已获准按 Apache-2.0 分发，两处 LibreChat MIT 声明均保留。Heron 模型卡声明 Apache-2.0，TableFormer 声明 CDLA-Permissive-2.0，RapidOCR ONNX 资源保留 PaddleOCR 归属。MongoDB 直接使用官方镜像。OpenCV 随包第三方声明列有 FFmpeg 和 Qt 5。分发 GHCR 二进制前，还需将对应源代码提供义务和声明逐项与实际二进制核对。源码包不含模型权重和密钥。[模型来源与哈希](../../deploy/models.lock.json) · [Python 许可清单](../release/python-licenses-beta.2.tsv) · [Node 许可清单](../release/node-lock-licenses.tsv)

[版本公告处置矩阵](../release/advisory-matrix-beta.2.tsv) · [镜像公告处置矩阵](../release/image-advisories-0.1.0-beta.2.tsv) · [已安装组件](../release/installed-osv-beta.2.json) · [镜像层凭据规则复核](../release/layer-review-beta.2.tsv)

## 全新安装与资源

Linux amd64，Ubuntu 24.04.5，i9-13980HX，宿主机约 62.5 GiB 内存。独立 rootless Docker 引擎启动时为零镜像、零数据卷。全新源码目录、独立生成的凭据、网络、四个卷和回环端口，按 README 执行。Docker Engine 29.8.0，Compose 5.5.1。下表为该机器的单次观测。[安装步骤](deployment.md) · [原始测量记录](../release/cold-install-beta.2.json)

| 口径 | 观测值 |
| --- | ---: |
| 拉取、解包并从公开来源构建五个业务镜像 | 451.06 秒 |
| 11 份解析模型相关文件下载并校验，合计 416,184,353 字节 | 91.16 秒 |
| 已备齐镜像和模型，首次启动至五服务健康 | 20.04 秒 |
| 空引擎开始至全部健康，含准备阶段 | 563 秒 |
| 停止后再次启动已有容器至健康 | 20.10 秒 |
| 配置模型后创建首个知识库 | 10 毫秒 |
| 48 字节 TXT／1,313 字节单页表格 PDF／36,017 字节单页扫描 PDF 从上传至已索引 | 0.460／9.912／9.561 秒 |
| 无用户请求时五服务内存，三次快照中位数 | 533.8 MiB |
| 入库期间五服务合计最高观测内存／解析器最高值 | 1,823.6／1,454.1 MiB |
| 入库期间 CPU 中位数／最高采样值，100% 代表一个核心 | 195.16%／229.28% |
| Docker 报告的镜像／首次启动数据卷／构建缓存 | 5.887 GB／259 MB／5.001 GB |

在另一台空引擎中单独计时，固定摘要的 Node、Python、MongoDB、Meilisearch 和 pgvector 公共基础镜像分别拉取 118.72、125.96、155.92、133.98 和 76.18 秒。部分拉取并行进行，不宜相加。

首项包含下载、安装、编译和解包，未单独测量纯下载。测试用模型推理服务的开销单列于业务容器之外。Docker stats 约每两秒采样，可能漏过瞬时峰值。三份文件重启后均保持已索引。

## 真实检索、证据与 MCP

使用六份合成文件、七个问题。向量模型为 multilingual MiniLM-L12-v2（384 维），分类路由模型为 Qwen3-4B-Instruct-2507，均在 CPU 实际推理。六份文件全部完成向量化和入库。有预期来源的六题均在前两名找到目标。同义表达首位命中冷藏指南，跨文档问题前两位分别命中储存与运输。英文询问报销期限首位命中中文政策，中文询问冷藏温度在第二位命中英文资料。表格问题的首位为扫描 PDF 第 1 页，第二位为原生表格第 1 页。首段仅含年均值 35，第二段也含日均值 75。[查询、排名、相关性与失败样本](../release/real-rag-beta.2.json)

无关天文问题仍返回六条无关候选，当前检索分数不能用于保证问题有答案。七题串行端到端耗时 14.51–16.44 秒，中位数 15.19 秒。较小的 Qwen2.5-0.5B-Instruct 能通过连通测试和入库，但七次正式路由均产生无效输出。[小模型结果](../release/real-rag-small-beta.2.json) · [复测方法](real-model-test.md)

原始 HTTP 客户端协商协议 2025-03-26，发现 search、list_sources 和 fetch_evidence。Codex CLI 0.167.0-alpha.3.2 实际调用三项工具，列出六份来源，并读回扫描件第 1 页证据。无效令牌返回 HTTP 401。另一个有数据的知识库中，所有者能够检索测试文件，限域令牌对同一库返回零条结果，读取对应证据 ID 时得到工具错误。Cherry Studio 上一轮通过连接和工具发现，Claude Code、WorkBuddy 尚未实测。[客户端矩阵](mcp-integration.md)

[![真实模型检索及原页证据](../assets/screenshots/12-beta2-evidence.png)](../assets/screenshots/12-beta2-evidence.png)

[新版 OCR 结果](../assets/screenshots/11-beta2-ocr.png) · [十张原产品截图](../../README.zh-CN.md#产品展示)

## 回归与待办

服务端、前端类型检查和前端生产构建通过。单元测试通过 143 项、跳过 6 项。集成运行通过 228 项、跳过 1 项，该浏览器测试单独运行通过。Python 解析器通过 51 项。服务重启和数据持久化通过。远程 GitHub Actions、匿名 GHCR 拉取和使用公开发布地址重装尚未验证。清除剩余安全及分发阻塞后，才能创建公共仓库、打发布标签、推送镜像和验证公开安装。[路线图](../../ROADMAP.md)
