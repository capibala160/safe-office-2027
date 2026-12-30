"""Private BGE inference and OpenAI-compatible model gateway."""
import hashlib
import hmac
import httpx
from typing import Literal
import json
import os
import subprocess
import threading
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Header
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, StrictInt

MODEL = Path(__file__).resolve().parents[1] / "models/bge-small-zh-v1.5/model.onnx"
DIGEST = "69a0b846f4f116b5e6aabf9546ea6754d02264f3211a13a1bd69b31b8040749a"
capacity = threading.BoundedSemaphore(1)


class Tokens(BaseModel):
    ids: list[StrictInt] = Field(min_length=2, max_length=512)


def native_encode(session, ids):
    import numpy as np

    tokens = np.asarray([ids], dtype=np.int64)
    inputs = {
        "input_ids": tokens,
        "attention_mask": np.ones_like(tokens),
        "token_type_ids": np.zeros_like(tokens),
    }
    hidden = session.run(["last_hidden_state"], inputs)[0]
    vector = hidden[0, 0].astype(np.float64)
    norm = np.linalg.norm(vector)
    if vector.shape != (512,) or not np.isfinite(norm) or norm <= 0:
        raise RuntimeError("Invalid BGE output")
    return (vector / norm).astype(np.float32).tolist()


@contextmanager
def engine():
    if os.getenv("SAFE_OFFICE_AI_ENGINE") == "node":
        with subprocess.Popen(
            ["node", str(Path(__file__).with_name("bridge.cjs"))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        ) as child:
            def encode(ids):
                child.stdin.write(json.dumps(ids) + "\n")
                child.stdin.flush()
                return json.loads(child.stdout.readline())

            try:
                yield "node-onnx", encode
            finally:
                child.terminate()
        return

    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    session = ort.InferenceSession(str(MODEL), options, providers=["CPUExecutionProvider"])
    yield "onnxruntime", lambda ids: native_encode(session, ids)


@asynccontextmanager
async def lifespan(app):
    with MODEL.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != DIGEST:
            raise RuntimeError("BGE model does not match the knowledge index")
    with engine() as (name, encode):
        encode([101, 102])
        app.state.engine = name
        app.state.encode = encode
        app.state.completed = 0
        timeout = float(os.getenv("SAFE_OFFICE_LLM_TIMEOUT_MS") or 60000) / 1000
        limit = int(os.getenv("SAFE_OFFICE_AI_CONCURRENCY") or 4)
        limits = httpx.Limits(max_connections=max(1, min(limit, 32)))
        async with httpx.AsyncClient(timeout=httpx.Timeout(timeout, pool=5), limits=limits) as client:
            app.state.client = client
            yield
        del app.state.encode


app = FastAPI(lifespan=lifespan, openapi_url=None)
if os.getenv("SAFE_OFFICE_JIUWEN_ROOT"):
    from team import router
    app.include_router(router)


@app.exception_handler(RequestValidationError)
async def invalid_input(request, exc):
    return JSONResponse({"detail": "Invalid input"}, status_code=422)


@app.get("/health")
def health():
    return {"model": "bge-small-zh-v1.5", "engine": app.state.engine, "dimensions": 512, "completed": app.state.completed}


@app.post("/v1/embed")
def embed(data: Tokens):
    if min(data.ids) < 0 or max(data.ids) >= 21128:
        raise HTTPException(422, "Invalid token id")
    if not capacity.acquire(timeout=1.5):
        raise HTTPException(503, "Inference queue full")
    try:
        vector = app.state.encode(data.ids)
        app.state.completed += 1
        return {"digest": DIGEST, "vector": vector}
    finally:
        capacity.release()


class Message(BaseModel):
    role: Literal["system", "user", "assistant"]
    content: str = Field(max_length=1000000)


class Completion(BaseModel):
    model: str
    messages: list[Message] = Field(min_length=1, max_length=32)
    temperature: float = Field(default=0, ge=0, le=2)
    max_tokens: int | None = Field(default=None, gt=0)
    reasoning_effort: str | None = Field(default=None, max_length=32)
    stream: bool = False


@app.post("/v1/chat/completions")
async def complete(data: Completion, authorization: str = Header(default="")):
    token = os.getenv("SAFE_OFFICE_AI_TOKEN")
    endpoint = os.getenv("SAFE_OFFICE_AI_UPSTREAM_ENDPOINT")
    key = os.getenv("SAFE_OFFICE_AI_UPSTREAM_KEY")
    if not token or not endpoint or not key:
        raise HTTPException(503, "Gateway disabled")
    if not hmac.compare_digest(authorization.encode(), f"Bearer {token}".encode()):
        raise HTTPException(401, "Unauthorized")
    models = {os.getenv("SAFE_OFFICE_LLM_MODEL") or "glm-4-flash", os.getenv("SAFE_OFFICE_REVIEW_MODEL")}
    if not data.model or data.model not in models:
        raise HTTPException(403, "Model unavailable")

    client = app.state.client
    upstream = None
    streaming = False
    try:
        request = client.build_request(
            "POST", endpoint.rstrip("/") + "/chat/completions",
            headers={"Authorization": f"Bearer {key}"},
            json=data.model_dump(exclude_none=True, exclude_unset=True),
        )
        upstream = await client.send(request, stream=True)
        if not upstream.is_success:
            raise HTTPException(429 if upstream.status_code == 429 else 502, "Model request failed")
        if data.stream and upstream.headers.get("content-type", "").startswith("text/event-stream"):
            async def chunks():
                try:
                    async for chunk in upstream.aiter_bytes():
                        yield chunk
                except httpx.HTTPError:
                    # No completion marker: the client discards the interrupted answer.
                    return
                finally:
                    await upstream.aclose()

            streaming = True
            return StreamingResponse(chunks(), media_type="text/event-stream",
                                     headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
        await upstream.aread()
        return JSONResponse(upstream.json())
    except httpx.PoolTimeout:
        raise HTTPException(503, "Gateway busy") from None
    except httpx.TimeoutException:
        raise HTTPException(504, "Model timeout") from None
    except (httpx.HTTPError, ValueError):
        raise HTTPException(502, "Model unavailable") from None
    finally:
        if upstream is not None and not streaming:
            await upstream.aclose()
