# Beta.3 验收与安全审查

## 检索质量与性能

环境为 Ubuntu 24.04.5、Core i9-13980HX、62.5 GiB 内存和 Docker Engine 29.8.0。使用合成的仓储、差旅和空气监测文档。真实模型为运行在 CPU 上的 Qwen3-4B-Instruct-2507 与 paraphrase-multilingual-MiniLM-L12-v2。本轮 HTTP 共测量 13 次，含一次复测。测试主机同时执行了构建和回归。 [测试样本及结果](../release/p8-real-model.json)

- 8 个不同的正样本均命中预期来源，首次问题复测也通过。跨文档问题同时命中两个预期文档。有一题同时返回了预期列表以外的 PDF。
- 4 个负样本均返回空证据，覆盖无关问题、文档缺失事实和表面相似但无答案。MCP 验证同样返回证据不足。
- MCP 协议测试发现 3 个工具，读取表格第 1 页证据，拒绝无效令牌，且隔离第二个已入库知识库的检索与证据读取。

| 阶段 | 13 次请求中位数 |
| --- | ---: |
| HTTP 端到端 | 16,604 ms |
| 每次请求的模型客户端总等待 | 16,587 ms |
| 分类路由模型请求 | 9,961 ms |
| 验证候选证据的模型请求 | 7,041 ms |
| Embedding 请求 | 13 ms |
| 全文检索 | 6 ms |
| 向量索引查询 | 4 ms |
| 本地排序融合 | <1 ms |
| 核验前的证据读取、选择和范围检查 | 4 ms |
| 逐次扣除已测模型等待后的端到端耗时 | 23 ms |

模型请求时间包含服务计算和通信等待。全文和语义检索并行，不能相加。模型在首个查询前已初始化。首个查询耗时 15.46 秒，复测为 14.94 秒。Beta.2 的 7 题中位数为 15.19 秒。本轮样本和主机负载不同，数据不足以证明提速。

## 运行时安全

上一版的 59 条 Grype 记录对应 21 个公告编号。重建 OpenCV 后，16 条解析器系统包匹配消失。实际 Linux amd64 镜像的 libstdc++ 使用 POSIX 对齐分配。受限 PDF 由非 root、只读容器中的工作进程处理，解析服务使用 Compose 内部网络。DOCX 在 Web 服务通过 Mammoth 处理。公告矩阵记录了原始 PDF 元数据、PDFium XFA 空实现及 XML 后端的检查。数据库仍报告一项 libxml2 严重级别匹配，默认查询不接收用户 SQL 或 XML。数据库 SSL 已关闭，最终文件系统没有示例 TLS 私钥。 [公告处置矩阵](../release/p8-native-disposition.tsv) · [GCC 修复说明](https://github.com/gcc-mirror/gcc/commit/200183d4ab5d57575f3dfebc6af3baf649910b9e) · [Debian libxml2 公告](https://security-tracker.debian.org/tracker/CVE-2026-6653)

公开镜像还需按实际镜像摘要归档第三方对应源码及版权声明。 [第三方分发审查](../en/beta.3-third-party.md)
