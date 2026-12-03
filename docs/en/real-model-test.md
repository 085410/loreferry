# Repeat the CPU model evaluation

Use a fresh disposable checkout, an unused port and Node 24. The additional test model weights total 9.56 GB. The resource figures in the README exclude this provider. Public MiniLM and Qwen weights are downloaded from their publishers at the revisions in the manifest. The adapter uses the actual Transformer encoder with 128-token attention-mask mean pooling, L2 normalization and deterministic Qwen generation. It does not serve fixtures. Its container has no published port.

The test needs CPU memory for the 4B model in float32 and the encoder. Private-provider access is enabled only in this disposable installation. Start commands in one shell, from the checkout root. [Model inputs](../release/test-models-beta.2.json)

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

The report records each synthetic source, query, expected document, observed rank, score type and latency. The separate scope check creates another populated library and verifies that its evidence cannot be read with the first library's token. Cookies stay under the private working directory. To repeat the smaller-model experiment, use Qwen/Qwen2.5-0.5B-Instruct, set TEST_CHAT_DIRECTORY=chat on the provider and use a separate report filename. The small model failed the category-routing contract in the tested run.
