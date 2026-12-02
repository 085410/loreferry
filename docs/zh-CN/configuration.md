# 配置

| 变量 | 用途 |
| --- | --- |
| LOREFERRY_PUBLIC_URL | 浏览器和 MCP 使用的完整来源，含协议和外部端口；用于来源校验及安全 Cookie。 |
| LOREFERRY_HTTP_PORT | 回环监听端口，默认 4280。改动后同步设置公开访问地址。 |
| ENCRYPTION_KEY | 32 字节随机值，以 64 位十六进制表示。用于保护模型凭据和签名证据，须随数据库备份。 |
| INTERNAL_TOKEN | Web 调用私有解析器时使用的凭据。 |
| MONGO_PASSWORD / POSTGRES_PASSWORD | 新卷初始化口令。仅改环境变量不能修改已有数据库内的密码。 |
| MEILI_KEY | 后端与搜索服务共用的密钥。 |
| REGISTRATION_ENABLED | 创建所需账号后设为 false 可关闭注册。 |
| LOREFERRY_ALLOW_PRIVATE_PROVIDERS | 默认 false。仅在可信单用户环境确有内网推理需求时启用。元数据地址仍被阻止。 |
| COMPOSE_PROJECT_NAME | 独立部署的网络和数据卷命名空间。多个实例还需使用不同 Web 端口。 |

在新目录执行 `scripts/init-env.sh`，脚本调用 OpenSSL 生成五个独立随机值，保留已有配置。自行编写的必填变量留空时 Compose 会拒绝启动。私密保存 .env。

默认并发为一个 OCR 工作进程，每进程两个推理线程，队列有界。解析、向量化和发布分别限流。提高并发会增加内存占用。每个上传文件不超过 15 MiB，PDF 默认不超过 500 页。
