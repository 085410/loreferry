# LoreFerry Community Edition 0.1.0-beta.4

本次源码 Beta 增加 Linux amd64 Docker 安装脚本和可复用的容器产物审查流程。保留知识库默认操作、PDF 解析与 OCR、原文证据和三个带授权范围的 MCP 工具。

## 从源码安装

```sh
git clone --branch v0.1.0-beta.4 https://github.com/085410/loreferry.git
cd loreferry
./scripts/install.sh --build
```

打开 **http://127.0.0.1:4280**。配置聊天和嵌入模型，上传文档，再从检索结果打开原文。脚本会初始化本地凭据、构建镜像、校验模型并等待服务健康。重复运行保留已有数据和凭据。[Docker 部署指南](https://github.com/085410/loreferry/blob/v0.1.0-beta.4/docs/zh-CN/deployment.md)

## 客户端兼容性

| 客户端 | 验收状态 |
| --- | --- |
| Codex CLI | 连接、工具发现、检索和原文读取通过。 |
| Claude Code | 部分通过。真实模型发起检索，客户端收到证据。 |
| Cherry Studio | 部分通过。模型发起检索，正向和无证据两种查询均取得工具结果。 |
| WorkBuddy | 待有受支持的设备或获准的云端测试网络后验收。 |

[MCP 兼容性矩阵与配置](https://github.com/085410/loreferry/blob/v0.1.0-beta.4/docs/zh-CN/p9-mcp-validation.md)

## 分发与验收

公开 GHCR 分发仍待二进制审查。当前安装使用标签对应的源码，并直接拉取官方 MongoDB。实际验收、限制和剩余许可凭据见交付报告。[版本验收](https://github.com/085410/loreferry/blob/v0.1.0-beta.4/docs/release/p9-final-validation.md) · [变更日志](https://github.com/085410/loreferry/blob/v0.1.0-beta.4/CHANGELOG.md) · [安全政策](https://github.com/085410/loreferry/blob/v0.1.0-beta.4/SECURITY.md)

[宣传文案、真实截图和视频分镜](https://github.com/085410/loreferry/blob/v0.1.0-beta.4/docs/zh-CN/product-demo.md)
