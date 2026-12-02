"""Independent, private LoreFerry PDF parser and scoped vector store.

Run from this directory with `uvicorn main:app --host 0.0.0.0 --port 8000`.
No model preparation or network download is performed by this service.
"""

from __future__ import annotations

import asyncio
import hmac
import math
import os
import tempfile
import uuid
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import Annotated

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_DATASETS_OFFLINE"] = "1"

import psycopg2
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from pgvector.psycopg2 import register_vector
from psycopg2.extras import Json, execute_values
from psycopg2.pool import ThreadedConnectionPool
from pydantic import BaseModel, ConfigDict, Field, field_validator
from starlette.datastructures import Headers
from starlette.responses import JSONResponse

from app.docling_models import check_docling_models
from app.docling_workers import (
    DoclingWorkerCancelledError,
    DoclingWorkerError,
    DoclingWorkerIdentity,
    DoclingWorkerRegistry,
    PdfRenderWorkerRegistry,
)

MAX_PDF_BYTES = 15 * 1024 * 1024
MAX_BODY_BYTES = 64 * 1024 * 1024
MAX_VECTOR_DIMENSIONS = 16000
DB_POOL_SIZE = max(1, min(32, int(os.getenv("LOREFERRY_VECTOR_POOL_SIZE", "8"))))
PDF_TIMEOUT = max(10, min(1800, int(os.getenv("LOREFERRY_PDF_TIMEOUT_SECONDS", "1200"))))
pool: ThreadedConnectionPool | None = None
workers = DoclingWorkerRegistry(max_workers=int(os.getenv("RAG_PDF_MAX_WORKERS", "4")),
                               max_queue=int(os.getenv("RAG_PDF_MAX_QUEUE", "20")))
render_workers = PdfRenderWorkerRegistry()
query_slots = asyncio.Semaphore(DB_POOL_SIZE)


@contextmanager
def database():
    if pool is None:
        raise RuntimeError("VECTOR_STORE_NOT_READY")
    connection = pool.getconn()
    try:
        with connection:
            yield connection
    finally:
        pool.putconn(connection)


def initialize_database():
    global pool
    url = os.environ["DATABASE_URL"]
    with psycopg2.connect(url, connect_timeout=10) as connection:
        with connection.cursor() as cursor:
            cursor.execute("CREATE EXTENSION IF NOT EXISTS vector")
            cursor.execute("""
                CREATE TABLE IF NOT EXISTS loreferry_vector_spaces (
                    owner_id text NOT NULL,
                    fingerprint text NOT NULL,
                    dimensions integer NOT NULL CHECK (dimensions > 0 AND dimensions <= 16000),
                    PRIMARY KEY (owner_id, fingerprint)
                );
                CREATE TABLE IF NOT EXISTS loreferry_chunks (
                    owner_id text NOT NULL,
                    document_id text NOT NULL,
                    revision text NOT NULL,
                    fingerprint text NOT NULL,
                    id text NOT NULL,
                    text text NOT NULL,
                    embedding vector NOT NULL,
                    PRIMARY KEY (owner_id, document_id, revision, id),
                    FOREIGN KEY (owner_id, fingerprint)
                      REFERENCES loreferry_vector_spaces(owner_id, fingerprint)
                );
                CREATE INDEX IF NOT EXISTS loreferry_chunks_scope
                  ON loreferry_chunks(owner_id, fingerprint, document_id, revision);
            """)
    pool = ThreadedConnectionPool(1, DB_POOL_SIZE, url, connect_timeout=10)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if len(os.getenv("INTERNAL_TOKEN", "")) < 24:
        raise RuntimeError("INTERNAL_TOKEN must contain at least 24 characters")
    await asyncio.to_thread(initialize_database)
    yield
    await workers.shutdown()
    await render_workers.shutdown()
    if pool is not None:
        pool.closeall()


app = FastAPI(title="LoreFerry private parser and vector service", lifespan=lifespan,
              docs_url=None, redoc_url=None, openapi_url=None)


class BoundedRequestBody:
    """Authenticate private routes before buffering bounded request bodies."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or (scope["path"] == "/health" and scope["method"] in ("GET", "HEAD")):
            return await self.app(scope, receive, send)
        authorization = Headers(scope=scope).getlist("authorization")
        scheme, _, supplied = authorization[0].partition(" ") if len(authorization) == 1 else ("", "", "")
        expected = os.getenv("INTERNAL_TOKEN", "").encode()
        if scheme.lower() != "bearer" or not expected or not hmac.compare_digest(supplied.encode(), expected):
            response = JSONResponse(status_code=401, content={"detail": "INTERNAL_AUTH_REQUIRED"},
                                    headers={"WWW-Authenticate": "Bearer"})
            return await response(scope, receive, send)
        if scope["method"] in ("GET", "HEAD", "OPTIONS"):
            return await self.app(scope, receive, send)
        body = bytearray()
        try:
            async with asyncio.timeout(120):
                while True:
                    message = await receive()
                    if message["type"] == "http.disconnect":
                        return
                    chunk = message.get("body", b"")
                    if len(body) + len(chunk) > MAX_BODY_BYTES:
                        response = JSONResponse(status_code=413, content={"detail": "REQUEST_TOO_LARGE"})
                        return await response(scope, receive, send)
                    body.extend(chunk)
                    if not message.get("more_body", False):
                        break
        except TimeoutError:
            response = JSONResponse(status_code=408, content={"detail": "REQUEST_BODY_TIMEOUT"})
            return await response(scope, receive, send)
        delivered = False

        async def bounded_receive():
            nonlocal delivered
            if not delivered:
                delivered = True
                return {"type": "http.request", "body": bytes(body), "more_body": False}
            return await receive()

        return await self.app(scope, bounded_receive, send)


app.add_middleware(BoundedRequestBody)


Id = Annotated[str, Field(min_length=1, max_length=256, pattern=r"^[^\x00-\x1f]+$")]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class VectorChunk(StrictModel):
    id: Id
    text: str = Field(max_length=250000)
    vector: list[float] = Field(min_length=1, max_length=MAX_VECTOR_DIMENSIONS)

    @field_validator("vector")
    @classmethod
    def valid_vector(cls, value):
        if any(not math.isfinite(number) for number in value) or not any(value):
            raise ValueError("vector must be finite and nonzero")
        return value


class UpsertRequest(StrictModel):
    ownerId: Id
    documentId: Id
    revision: Id
    fingerprint: Id
    chunks: list[VectorChunk] = Field(min_length=1, max_length=1000)


class QueryRequest(StrictModel):
    ownerId: Id
    documentIds: list[Id] = Field(max_length=10000)
    fingerprint: Id
    vector: list[float] = Field(min_length=1, max_length=MAX_VECTOR_DIMENSIONS)
    limit: int = Field(default=20, ge=1, le=100)
    revisions: dict[Id, Id] | None = None

    @field_validator("vector")
    @classmethod
    def valid_vector(cls, value):
        return VectorChunk.valid_vector(value)


class DeleteRequest(StrictModel):
    ownerId: Id
    documentId: Id
    revision: Id | None = None


def store_vectors(body: UpsertRequest):
    dimensions = len(body.chunks[0].vector)
    if len({chunk.id for chunk in body.chunks}) != len(body.chunks):
        raise HTTPException(422, detail="DUPLICATE_CHUNK_ID")
    if any(len(chunk.vector) != dimensions for chunk in body.chunks):
        raise HTTPException(422, detail="VECTOR_DIMENSION_MISMATCH")
    if sum(len(chunk.text) for chunk in body.chunks) > 16 * 1024 * 1024:
        raise HTTPException(413, detail="CHUNK_TEXT_TOO_LARGE")
    with database() as connection:
        register_vector(connection)
        with connection.cursor() as cursor:
            cursor.execute("""INSERT INTO loreferry_vector_spaces(owner_id, fingerprint, dimensions)
                VALUES (%s, %s, %s) ON CONFLICT DO NOTHING""",
                (body.ownerId, body.fingerprint, dimensions))
            cursor.execute("""SELECT dimensions FROM loreferry_vector_spaces
                WHERE owner_id = %s AND fingerprint = %s FOR SHARE""",
                (body.ownerId, body.fingerprint))
            if cursor.fetchone()[0] != dimensions:
                raise HTTPException(409, detail="EMBEDDING_SPACE_DIMENSION_MISMATCH")
            execute_values(cursor, """INSERT INTO loreferry_chunks
                (owner_id, document_id, revision, fingerprint, id, text, embedding)
                VALUES %s ON CONFLICT (owner_id, document_id, revision, id) DO UPDATE
                SET fingerprint = EXCLUDED.fingerprint, text = EXCLUDED.text,
                    embedding = EXCLUDED.embedding""", [
                    (body.ownerId, body.documentId, body.revision, body.fingerprint,
                     chunk.id, chunk.text, str(chunk.vector)) for chunk in body.chunks
                ], template="(%s, %s, %s, %s, %s, %s, %s::vector)")
    return {"upserted": len(body.chunks)}


def query_vectors(body: QueryRequest):
    if not body.documentIds:
        return []
    if body.revisions is not None and len(body.revisions) > 10000:
        raise HTTPException(422, detail="TOO_MANY_REVISIONS")
    with database() as connection:
        register_vector(connection)
        with connection.cursor() as cursor:
            cursor.execute("SELECT dimensions FROM loreferry_vector_spaces WHERE owner_id=%s AND fingerprint=%s",
                           (body.ownerId, body.fingerprint))
            space = cursor.fetchone()
            if space is None:
                return []
            if space[0] != len(body.vector):
                raise HTTPException(409, detail="EMBEDDING_SPACE_DIMENSION_MISMATCH")
            # MATERIALIZED first scopes all candidates, including active revisions.
            # Distance calculations cannot inspect other accounts or incompatible dimensions.
            revision_filter = ""
            params = [body.ownerId, body.fingerprint, body.documentIds]
            if body.revisions is not None:
                revision_filter = "AND revision = %s::jsonb ->> document_id"
                params.append(Json(body.revisions))
            params.extend([str(body.vector), body.limit])
            cursor.execute(f"""WITH scoped AS MATERIALIZED (
                SELECT id, document_id, revision, text, embedding FROM loreferry_chunks
                WHERE owner_id = %s AND fingerprint = %s AND document_id = ANY(%s)
                  {revision_filter}
            ) SELECT id, document_id, revision, text, embedding <=> %s::vector AS distance
              FROM scoped ORDER BY distance ASC, id ASC LIMIT %s""", params)
            return [{"id": row[0], "documentId": row[1], "revision": row[2],
                     "text": row[3], "distance": float(row[4])} for row in cursor.fetchall()]


def delete_vectors(body: DeleteRequest):
    with database() as connection:
        with connection.cursor() as cursor:
            params = [body.ownerId, body.documentId]
            revision_filter = ""
            if body.revision is not None:
                revision_filter = "AND revision = %s"
                params.append(body.revision)
            cursor.execute(f"DELETE FROM loreferry_chunks WHERE owner_id=%s AND document_id=%s {revision_filter}", params)
            deleted = cursor.rowcount
    return {"deleted": deleted}


async def run_database(operation, body):
    try:
        async with query_slots:
            return await asyncio.to_thread(operation, body)
    except psycopg2.Error:
        raise HTTPException(503, detail="VECTOR_STORE_UNAVAILABLE") from None


@app.get("/health")
async def health():
    readiness = await asyncio.to_thread(check_docling_models)
    parser_pool = workers.health()
    parser_ready = readiness.ready and parser_pool["acceptingParses"]
    return {"status": "ok" if parser_ready and pool is not None else "degraded", "vectorsReady": pool is not None,
            "parserReady": parser_ready, "modelsReady": readiness.ready, "doclingVersion": readiness.docling_version,
            "missingModels": readiness.missing_families,
            "activeParses": workers.active_count(), "queuedParses": workers.queued_count(),
            "parserPool": parser_pool, "previewRenderPool": render_workers.health()}


@app.post("/parse/pdf")
async def parse_pdf(request: Request, file: Annotated[UploadFile, File()]):
    filename = Path(file.filename or "document.pdf").name
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(415, detail="PDF_REQUIRED")
    try:
        with tempfile.TemporaryDirectory(prefix="loreferry-pdf-") as directory:
            source = Path(directory) / "source.pdf"
            size = 0
            signature = b""
            with source.open("wb") as destination:
                while chunk := await file.read(1024 * 1024):
                    if size == 0:
                        signature = chunk[:1024]
                    size += len(chunk)
                    if size > MAX_PDF_BYTES:
                        raise HTTPException(413, detail="DOCUMENT_TOO_LARGE")
                    destination.write(chunk)
            if b"%PDF-" not in signature:
                raise HTTPException(422, detail="INVALID_PDF")
            run_id = uuid.uuid4().hex
            identity = DoclingWorkerIdentity("loreferry", "private", run_id, run_id, run_id)
            task = asyncio.create_task(workers.parse(identity, source, filename, Path(directory) / "result.json"))
            try:
                async with asyncio.timeout(PDF_TIMEOUT):
                    while not task.done():
                        if await request.is_disconnected():
                            raise HTTPException(499, detail="PARSE_CANCELLED")
                        await asyncio.sleep(0.1)
                    return await task
            except TimeoutError:
                workers.note_resource_failure()
                raise HTTPException(504, detail="DOCLING_PARSE_TIMEOUT") from None
            finally:
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
    except DoclingWorkerError as error:
        status = 429 if error.code == "DOCLING_PARSE_QUEUE_FULL" else 503
        raise HTTPException(status, detail=error.code) from None
    except DoclingWorkerCancelledError:
        raise HTTPException(499, detail="PARSE_CANCELLED") from None
    finally:
        await file.close()


@app.post("/preview/pdf")
async def preview_pdf(request: Request, file: Annotated[UploadFile, File()],
                      page: Annotated[int, Form(ge=1, le=500)],
                      locate: Annotated[bool, Form()] = True):
    filename = Path(file.filename or "document.pdf").name
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(415, detail="PDF_REQUIRED")
    try:
        with tempfile.TemporaryDirectory(prefix="loreferry-preview-") as directory:
            source = Path(directory) / "source.pdf"
            size, signature = 0, b""
            with source.open("wb") as destination:
                while chunk := await file.read(1024 * 1024):
                    if size == 0:
                        signature = chunk[:1024]
                    size += len(chunk)
                    if size > MAX_PDF_BYTES:
                        raise HTTPException(413, detail="DOCUMENT_TOO_LARGE")
                    destination.write(chunk)
            if b"%PDF-" not in signature:
                raise HTTPException(422, detail="INVALID_PDF")
            run_id = uuid.uuid4().hex
            identity = DoclingWorkerIdentity("loreferry", "private-preview", run_id, run_id, run_id)
            # Stored geometry already identifies the hit. Rendering it must not
            # queue behind document OCR or initialize its models on a cold start.
            preview_workers = workers if locate else render_workers
            task = asyncio.create_task(preview_workers.parse(identity, source, filename, Path(directory) / "preview.json",
                                                            operation="preview", page=page, locate=locate))
            try:
                async with asyncio.timeout(min(PDF_TIMEOUT, 180)):
                    while not task.done():
                        if await request.is_disconnected():
                            raise HTTPException(499, detail="PREVIEW_CANCELLED")
                        await asyncio.sleep(0.1)
                    return await task
            except TimeoutError:
                preview_workers.note_resource_failure()
                raise HTTPException(504, detail="PDF_PREVIEW_TIMEOUT") from None
            finally:
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
    except DoclingWorkerError as error:
        statuses = {"DOCUMENT_TOO_LARGE": 413, "PDF_TOO_MANY_PAGES": 422,
                    "PDF_PAGE_INVALID": 422, "PDF_PASSWORD_PROTECTED": 422,
                    "PDF_PREVIEW_FAILED": 422, "DOCLING_PARSE_QUEUE_FULL": 429}
        raise HTTPException(statuses.get(error.code, 503), detail=error.code) from None
    except DoclingWorkerCancelledError:
        raise HTTPException(499, detail="PREVIEW_CANCELLED") from None
    finally:
        await file.close()


@app.post("/vectors/upsert")
async def upsert(body: UpsertRequest):
    return await run_database(store_vectors, body)


@app.post("/vectors/query")
async def query(body: QueryRequest):
    return await run_database(query_vectors, body)


@app.post("/vectors/delete")
async def delete(body: DeleteRequest):
    return await run_database(delete_vectors, body)
