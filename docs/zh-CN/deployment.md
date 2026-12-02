# 部署 LoreFerry CE

## 使用已准备的镜像

实测环境为 Linux x86-64、Docker Engine 29.8.0、Compose 5.5.1 和 OpenSSL。尚未验证最低版本和 ARM64。默认五个服务部署在同一台主机，仅在回环地址开放 Web 端口。

在项目根目录操作。离线部署前，Docker 中需要有应用镜像和 compose.yaml 所列的三个基础镜像，并将已获准使用的模型放在 `models/docling-artifacts/`。解析容器 UID 65534 需要读取权限，Web 以 UID 1000 运行。本次私有验收目录已准备好镜像与缓存。

```sh
./scripts/init-env.sh
./scripts/start.sh
docker compose ps
docker compose logs --tail 100 web parser
```

打开 **http://127.0.0.1:4280**，创建账号，连接对话及向量模型，然后上传文档。初始化脚本使用随机密钥。完成所需账号注册后，可通过 `REGISTRATION_ENABLED=false` 关闭注册。

## 从源码构建

仓库提供基于公共基础镜像的构建配方。另一台裸机从互联网构建全栈仍待验收。本次运行使用本地已有的依赖和离线模型。当前没有公开 GHCR 标签。

```sh
./scripts/init-env.sh
docker compose pull mongo postgres search
docker compose build
# 仅缺少模型缓存时显式联网准备模型
./scripts/prepare-models.sh
./scripts/start.sh
```

Web 使用 npm 锁文件与 Node 24.16，Python 构建固定了解析器及模型接口版本。模型准备脚本获取 Docling 布局、TableFormer 和支持中文的 ONNX OCR 文件。模型授权单独审查。正常解析进程只读挂载模型并禁用自动下载。镜像和模型下载需要相应的网络条件。容器无法通过自身的回环地址访问仅绑定在宿主机回环地址的代理。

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

使用经审核的离线构建输入时，可执行 `scripts/build-images.sh --offline`，指定已有的 Web 生产依赖镜像以及 Debian 13 Python 依赖镜像。解析器最终阶段只复制系统运行时目录和 CE 解析源码。准备输入时须保留相应依赖清单和法律声明。
