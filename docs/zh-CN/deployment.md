# 部署 LoreFerry CE

本 Beta 面向 Linux x86-64。验收使用 Docker Engine 29.8.0、Compose 5.5.1。安装器在 Docker 中准备模型，宿主机需要 Docker 和 Linux 自带的命令行工具。最低硬件配置和 ARM64 仍待验证。

## 一键安装

公开 Beta 通过源码构建安装，GHCR 镜像仍在审查中。[推荐商业模型配置](model-configuration.md)

在包含 `compose.yaml` 的发行版本目录执行。默认使用本机 4280 端口，请确保端口空闲。通过 Docker 从源码构建：

```sh
./scripts/install.sh --build
```

通过预构建镜像安装需要对应版本的 `deploy/images-linux-amd64.lock`，其中记录 SHA-256 镜像清单摘要。发行版本随附经审查的公开锁文件后，在对应源码目录运行 `./scripts/install.sh`。当前工作区尚无经批准的公开锁文件。自建可信镜像仓库的管理员可运行 `./scripts/install.sh --images /绝对路径/image.lock`。锁文件每行填写服务名（`web`、`parser`、`postgres` 或 `search`）、空格及完整的 `repository@sha256:…`。MongoDB 由 Compose 从 `compose.yaml` 固定的官方镜像直接拉取。

脚本会检查 Linux amd64、Compose 和端口，首次运行生成凭据，校验下载的 OCR 模型并等待五个服务健康。一次性下载容器使用 HTTPS，运行时解析服务继续使用隔离网络。如需代理，请使用 Docker 容器可访问的地址。

使用安装时相同的模式参数，追加 `status`、`stop`、`restart` 或 `down`。例如 `./scripts/install.sh --build restart` 使用已准备好的本地镜像重启并等待健康。`down` 移除容器和网络，保留数据卷和模型。更换本机端口时同时设置 `LOREFERRY_HTTP_PORT` 和 `LOREFERRY_PUBLIC_URL`。升级时沿用原来的 `COMPOSE_PROJECT_NAME` 和私密 `.env`。

升级前先用当前 Compose 项目[做一次冷备份](backup-restore.md)，签出目标版本并用相同的项目名和 `.env` 执行其安装脚本。使用镜像时采用目标版本对应的锁文件。回滚请选择与备份匹配的版本和镜像，在新项目恢复。操作细节见[备份与恢复](backup-restore.md)。

## 手动源码安装

进入含 `compose.yaml` 的源码目录，执行以下命令。Web 默认使用宿主机回环端口 4280，该端口需可用。

```sh
./scripts/init-env.sh
./scripts/build-images.sh
./scripts/prepare-models.sh
./scripts/start.sh
docker compose ps
```

打开 **http://127.0.0.1:4280** 创建账号。配置并测试聊天和向量模型，然后建立知识库。初始化脚本在权限受限的 .env 文件中生成本次部署的凭据。可用 `docker compose logs --tail 100 web parser` 查看日志。

构建会下载已锁定摘要的官方基础镜像、发行版签名包、带完整性校验的 npm 依赖和带哈希的 Python wheel，其中包括 CPU 版 PyTorch。模型准备脚本按清单下载固定修订，核对 SHA-256 后供解析器只读挂载。保持目录对 UID 65534 可读。首次构建需要联网。在 Linux 上，若代理仅监听宿主机回环地址，构建前在当前 shell 导出 `LOREFERRY_BUILD_NETWORK=host`。同机多套部署请使用不同的端口和 `COMPOSE_PROJECT_NAME`。[模型清单](../../deploy/models.lock.json)

同一台机器后续启动执行 `./scripts/start.sh`。按需设置 `REGISTRATION_ENABLED=false` 关闭注册。冷安装及热启动口径见[验收记录](release-notes.md)。

## 源码开发

在新的开发目录使用 `npm ci` 安装锁定依赖，或使用本次已准备的本地依赖。下列命令用于独立开发目录；先确认开发端口可用，同一端口只能运行一个 Web 进程。

```sh
./scripts/init-env.sh
docker compose -f compose.yaml -f deploy/development.yaml up -d mongo postgres search parser
set -a
. ./.env
set +a
export MONGO_URL="mongodb://loreferry:${MONGO_PASSWORD}@127.0.0.1:27029/?authSource=admin"
npm run typecheck
npm run typecheck:client
npm run build
npm start
```

在加载相同环境变量的另一个终端执行 `npm test`、`npm run test:integration`、`npm run test:browser`。后两项需要基础服务。浏览器测试使用 `/usr/bin/google-chrome`。在解析镜像中挂载 tests 目录后，可运行 `python -m unittest discover -s tests`。可选 Vite 界面端口为 4290。开发配置将 MongoDB 27029、Meilisearch 7712、PostgreSQL 5444、解析器 8012 绑定到回环地址。

## 维护

`docker compose stop` 停止进程，`docker compose start` 恢复原容器。`docker compose down` 删除容器和网络并保留命名卷。删除卷会永久移除相应数据。

升级前停止服务，制作冷备份，保存旧版本源码和镜像。载入或构建新版本后执行 `docker compose up -d --wait`，验证文档、原文预览和带权限的 MCP 检索。回滚时将对应备份恢复至新项目。卸载服务使用 `docker compose down`，另行保管备份和模型缓存。

通过可信反向代理终结 HTTPS，转发至回环 Web 端口，保留公网 Host。将 `LOREFERRY_PUBLIC_URL` 设为准确的 HTTPS 来源并重新创建 Web 容器。解析及存储服务保持私网，MCP 与聊天路径允许流式返回。多人环境保留模型地址网络限制。

## 重建私有演示

在一次性项目及空闲端口上使用可选演示配置。它会额外启动一个私网适配器，生成确定性向量与分类响应，不消耗商业模型额度。这个配置仅为指定演示地址放行，没有额外宿主机端口。

```sh
docker compose -f compose.yaml -f deploy/demo/compose.yaml up -d --no-build --pull never --wait
node scripts/showcase.mjs
```

截图脚本需要项目开发依赖和 Chrome。它确认服务为演示模式，创建合成账号与文件，操作真实浏览器，并将十张图片写入文档目录。演示数据保留供查看。手动配置时，演示地址为 `http://models.example.test:8080/v1`，模型名称为 `fixture-chat` 和 `fixture-embedding`，托管服务表单填写一次性测试密钥。正式环境使用真实供应商。
