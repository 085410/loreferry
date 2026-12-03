# 复现真实 CPU 模型验收

使用一次性源码目录、空闲端口和 Node 24。附加测试权重共 9.56 GB，README 中的产品资源数据不含这些推理开销。脚本按照清单从发布者固定修订下载 MiniLM 和 Qwen。适配器实际运行 Transformer 编码器，采用 128 token 截断、按注意力掩码均值池化及 L2 归一化，Qwen 执行确定性生成。该容器不发布宿主机端口。

测试主机需要能容纳 float32 的 4B 模型及向量编码器。仅在这一独立测试部署中允许访问私有模型地址。在同一个 shell 中从仓库根目录执行。[测试权重来源](../release/test-models-beta.2.json)

```sh
export COMPOSE_PROJECT_NAME=loreferry-acceptance
export LOREFERRY_HTTP_PORT=4288
export LOREFERRY_PUBLIC_URL=http://127.0.0.1:4288
export LOREFERRY_ALLOW_PRIVATE_PROVIDERS=true
export NO_PROXY="real-model,localhost,127.0.0.1,${NO_PROXY:-}"
export TEST_CHAT_MODEL=Qwen/Qwen3-4B-Instruct-2507
export REAL_RAG_PRIVATE_DIR="$PWD/.local/acceptance"
export REAL_RAG_REPORT="$REAL_RAG_PRIVATE_DIR/results.json"
mkdir -p -m 700 "$REAL_RAG_PRIVATE_DIR"
./scripts/init-env.sh
./scripts/build-images.sh
./scripts/prepare-models.sh
./scripts/start.sh
python3 scripts/prepare-models.py --manifest docs/release/test-models-beta.2.json --directory "$REAL_RAG_PRIVATE_DIR/weights"
docker run -d --name loreferry-acceptance-model \
  --network "${COMPOSE_PROJECT_NAME}_default" --network-alias real-model \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -e HF_HUB_OFFLINE=1 -e HF_HOME=/tmp -e TOKENIZERS_PARALLELISM=false \
  -e TEST_CHAT_MODEL -e TEST_CHAT_DIRECTORY=strong -e TEST_CPU_THREADS=6 \
  -v "$REAL_RAG_PRIVATE_DIR/weights:/weights:ro" \
  -v "$PWD/scripts/release/real-provider.py:/test/provider.py:ro" \
  loreferry-parser:0.1.0-beta.2 uvicorn provider:app --app-dir /test --host 0.0.0.0 --port 8080 --no-access-log
docker compose exec -T web node --input-type=module -e "for(let n=0;n<120;n++){try{if((await fetch('http://real-model:8080/v1/models')).ok)process.exit(0)}catch{}await new Promise(r=>setTimeout(r,1000))}process.exit(1)"
node scripts/release/real-rag.mjs
node scripts/release/scoped-evidence.mjs
docker rm -f loreferry-acceptance-model
docker compose down
```

输出记录合成文件、问题、预期来源、实际排名、分数类型及延迟。第二个脚本创建另一个已入库的知识库，验证第一个库的令牌无法读取其证据。会话凭据仅存放在权限受限的工作目录。复测小模型可改用 Qwen/Qwen2.5-0.5B-Instruct，在推理容器上设置 TEST_CHAT_DIRECTORY=chat，并使用独立报告文件名。实测该模型不能稳定遵守分类路由输出约束。
