# LoreFerry Community Edition 0.1.0-beta.5

这是一次源码维护发布。分类路由返回格式错误时，系统会在原超时窗口内重试一次。若仍无法解析，系统可继续检索授权范围内的未分类文档，并核验证据。无效的分类选择仍会被拒绝。模型供应商可自行配置。

## Linux amd64 源码安装

```sh
git clone --branch v0.1.0-beta.5 https://github.com/085410/loreferry.git
cd loreferry
./scripts/install.sh --build
```

启动后打开 **http://127.0.0.1:4280**。安装脚本会构建本地镜像并校验模型文件。公开 GHCR 镜像仍待分发审查。[Docker 部署指南](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/docs/zh-CN/deployment.md)

Beta.4 使用 DeepSeek Flash 与智谱 Embedding-3（1024 维），在一台 Ubuntu 主机上用六份合成文档和 13 个问题实测，端到端中位耗时为 2.75 秒。这是 Beta.4 的测试结果。[模型配置](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/docs/zh-CN/model-configuration.md) · [Beta.4 测试记录](https://github.com/085410/loreferry/blob/v0.1.0-beta.4/docs/release/p9-final-validation.md)

[English release notes](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/docs/en/beta.5.md) · [验收与分发审查](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/docs/release/freeze-beta5.md) · [MCP 兼容性](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/docs/zh-CN/p9-mcp-validation.md) · [安全政策](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/SECURITY.md)
