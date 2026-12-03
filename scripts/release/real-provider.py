"""CPU-only test endpoint for two revision-locked local models. Attach to a disposable internal network."""
import json
import os
from pathlib import Path
import torch
from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from transformers import AutoModel, AutoModelForCausalLM, AutoTokenizer

MINI = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
QWEN = os.environ.get("TEST_CHAT_MODEL", "Qwen/Qwen2.5-0.5B-Instruct")
CHAT_DIR = os.environ.get("TEST_CHAT_DIRECTORY", "chat")
ROOT = Path("/weights")
torch.set_num_threads(int(os.environ.get("TEST_CPU_THREADS", "2")))
mini_tokens = AutoTokenizer.from_pretrained(ROOT / "mini", local_files_only=True)
mini = AutoModel.from_pretrained(ROOT / "mini", local_files_only=True).eval()
chat_tokens = AutoTokenizer.from_pretrained(ROOT / CHAT_DIR, local_files_only=True)
chat = AutoModelForCausalLM.from_pretrained(ROOT / CHAT_DIR, local_files_only=True, dtype=torch.float32).eval()
app = FastAPI(docs_url=None, redoc_url=None)


@app.get("/v1/models")
def models():
    return {"object": "list", "data": [{"id": name, "object": "model"} for name in (MINI, QWEN)]}


@app.post("/v1/embeddings")
@torch.inference_mode()
def embeddings(payload: dict):
    if payload.get("model") != MINI:
        raise HTTPException(400, "Unknown embedding model")
    texts = payload["input"]
    batch = mini_tokens([texts] if isinstance(texts, str) else texts, padding=True,
                        truncation=True, max_length=128, return_tensors="pt")
    hidden = mini(**batch).last_hidden_state
    mask = batch["attention_mask"].unsqueeze(-1)
    vectors = torch.nn.functional.normalize((hidden * mask).sum(1) / mask.sum(1).clamp(min=1), dim=1)
    return {"model": MINI, "object": "list", "data": [
        {"object": "embedding", "index": n, "embedding": vector.tolist()}
        for n, vector in enumerate(vectors)]}


@app.post("/v1/chat/completions")
@torch.inference_mode()
def completions(payload: dict):
    if payload.get("model") != QWEN:
        raise HTTPException(400, "Unknown chat model")
    prompt = chat_tokens.apply_chat_template(payload["messages"], tokenize=False, add_generation_prompt=True)
    batch = chat_tokens(prompt, return_tensors="pt")
    output = chat.generate(**batch, do_sample=False, max_new_tokens=240,
                           pad_token_id=chat_tokens.eos_token_id)
    answer = chat_tokens.decode(output[0, batch.input_ids.shape[1]:], skip_special_tokens=True)
    if payload.get("stream"):
        message = {"model": QWEN, "choices": [{"index": 0, "delta": {"content": answer}}]}
        return StreamingResponse(iter(["data: " + json.dumps(message) + "\n\n", "data: [DONE]\n\n"]),
                                 media_type="text/event-stream")
    return {"model": QWEN, "choices": [{"index": 0, "message": {"role": "assistant", "content": answer}}]}
