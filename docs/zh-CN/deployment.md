# 部署 LoreFerry CE

本本 Beta 面向 Linux x86-64。验收使用 Docker Engine 29.8.0、Compose 5.5.1 和 OpenSSL。宿主机有 Python 3 时直接准备模型，也支持使用已构建的解析镜像。最低硬件配置和 ARM64 仍待验证。

## 首次安装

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
