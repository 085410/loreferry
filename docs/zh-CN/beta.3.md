# LoreFerry Community Edition 0.1.0-beta.3

LoreFerry 是轻量化知识库，支持文档检索、证据追溯和 MCP 接入。本 Beta 面向 Linux x86-64。

## 更新内容

- 检索使用对话模型核验候选片段是否支撑问题。没有足够证据时，产品界面和 MCP 会明确返回相应状态。既有 MCP 工具名和输入格式继续可用。
- 解析镜像从已校验的源码编译单一 OpenCV 模块。构建移除了 OpenCV 的 Qt 和 FFmpeg 依赖。
- PostgreSQL 客户端使用 Debian 的 libpq。默认 Compose 将解析服务与 PostgreSQL 放在内部网络。
- Beta.3 安全和性能报告记录了实际模型、实测耗时和待完成的容器分发义务。

## 快速启动

```sh
git clone --branch v0.1.0-beta.3 https://github.com/085410/loreferry.git
cd loreferry
./scripts/init-env.sh
./scripts/build-images.sh
./scripts/prepare-models.sh
./scripts/start.sh
docker compose ps
```

打开 **http://127.0.0.1:4280**。创建账号并连接对话模型和向量模型，再新建知识库并上传文档。使用可信任的模型服务。核验证据时，对话模型会收到检索授权范围内的候选片段。

## 已知限制

首次构建需要 Docker Engine、Compose v2、用于构建缓存的磁盘空间，以及到公共软件源与模型仓库的网络连接。支持 PDF、DOCX、Markdown 和 TXT。默认仅监听本机。计划对外访问时，先审查部署配置并设置带认证的 TLS 反向代理。

使用本版本源码在本机构建 Beta 镜像。GHCR 发布仍需完成对应原生源码、许可声明和最终镜像验证。 [部署指南](deployment.md) · [安全审查](beta.3-validation.md) · [更新日志](../../CHANGELOG.md)
