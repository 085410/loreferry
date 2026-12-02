# 备份与恢复

完整副本包括四个命名卷、配套加密及服务密钥和对应版本的模型。MongoDB 保存所有权与版本，PostgreSQL 保存向量，Meilisearch 保存词法索引，应用卷保存原件与 manifest。首次恢复使用相同应用版本。

```sh
docker compose stop
./scripts/backup.sh /absolute/path/to/new-backup
docker compose start
```

备份包含敏感配置和文档，请私密保管。四个卷全部导出后脚本才会生成 SHA-256 清单。另行保存验证过的模型目录。恢复应在全新目录和项目执行，准备相同镜像与模型。恢复脚本拒绝覆盖已有目标卷。

```sh
export COMPOSE_PROJECT_NAME=loreferry-restore
./scripts/restore.sh /absolute/path/to/new-backup
export LOREFERRY_HTTP_PORT=4283 LOREFERRY_PUBLIC_URL=http://127.0.0.1:4283
./scripts/start.sh
```

切换流量前验证账号、文档数量、原件、原页预览、检索及 MCP 范围。恢复中断时保留备份，另选全新项目重试。
