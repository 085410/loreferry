"""In-process private API contract tests; no ports, database or models."""
import asyncio
import importlib.util
import os
import unittest
from unittest.mock import patch


HAS_API = all(importlib.util.find_spec(name) for name in ("fastapi", "httpx", "psycopg2", "pgvector"))


@unittest.skipUnless(HAS_API, "requires existing parser image API dependencies")
class PreviewApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        import httpx
        import main
        self.main = main
        self.calls = []
        self.error = None
        self.token = "isolated-preview-contract-token"
        self.environment = patch.dict(os.environ, {"INTERNAL_TOKEN": self.token})
        self.environment.start()
        async def fake_parse(identity, source_path, filename, result_path, *, operation="parse", page=None, locate=True, lane="locator"):
            self.calls.append({"operation": operation, "page": page, "filename": filename,
                               "signature": source_path.read_bytes()[:5], "identity": identity, "locate": locate,
                               "lane": lane})
            if self.error:
                raise self.error
            return {"version": 1, "page": page, "width": 1, "height": 1,
                    "imageBase64": "iVBORw0KGgo=", "regions": [], "warning": "PDF_PREVIEW_REGIONS_UNAVAILABLE"}
        self.worker = patch.object(main.workers, "parse", side_effect=fake_parse)
        self.worker.start()
        async def fake_render(*args, **kwargs):
            return await fake_parse(*args, **kwargs, lane="render")
        self.render_worker = patch.object(main.render_workers, "parse", side_effect=fake_render)
        self.render_worker.start()
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://private")

    async def asyncTearDown(self):
        await self.client.aclose()
        self.worker.stop()
        self.render_worker.stop()
        self.environment.stop()

    async def test_health_reports_resource_admission_separately_from_model_files(self):
        from types import SimpleNamespace
        with patch.object(self.main, "check_docling_models", return_value=SimpleNamespace(ready=True, docling_version="fixture", missing_families=[])), \
                patch.object(self.main.workers, "health", return_value={"acceptingParses": False, "admissionReason": "worker_memory_budget"}):
            result = (await self.client.get("/health")).json()
        self.assertEqual(result["status"], "degraded")
        self.assertTrue(result["modelsReady"])
        self.assertFalse(result["parserReady"])
        self.assertEqual(result["parserPool"]["admissionReason"], "worker_memory_budget")

    async def post(self, page="6", content=b"%PDF-1.4\nfixture", name="source.pdf", authorized=True, locate=None):
        headers = {"authorization": f"Bearer {self.token}"} if authorized else {}
        data = {"page": page, **({"locate": locate} if locate is not None else {})}
        return await self.client.post("/preview/pdf", data=data, files={"file": (name, content, "application/pdf")}, headers=headers)

    async def test_private_preview_contract_forwards_one_physical_page_to_locator_pool(self):
        result = await self.post()
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["page"], 6)
        self.assertEqual(result.json()["regions"], [])
        self.assertEqual(self.calls[0]["operation"], "preview")
        self.assertEqual(self.calls[0]["page"], 6)
        self.assertEqual(self.calls[0]["signature"], b"%PDF-")
        self.assertEqual(self.calls[0]["identity"].knowledge_base_id, "private-preview")
        self.assertTrue(self.calls[0]["locate"])
        self.assertEqual(self.calls[0]["lane"], "locator")

    async def test_stored_geometry_mode_forwards_false_and_invalid_boolean_is_rejected(self):
        self.assertEqual((await self.post(locate="false")).status_code, 200)
        self.assertFalse(self.calls[0]["locate"])
        self.assertEqual(self.calls[0]["lane"], "render")
        self.assertEqual((await self.post(locate="not-a-boolean")).status_code, 422)
        self.assertEqual(len(self.calls), 1)

    async def test_unauthorized_invalid_pages_signatures_and_extensions_never_reach_pool(self):
        self.assertEqual((await self.post(authorized=False)).status_code, 401)
        for page in ("0", "501", "x", "1.5"):
            self.assertEqual((await self.post(page=page)).status_code, 422)
        self.assertEqual((await self.post(content=b"not pdf")).status_code, 422)
        self.assertEqual((await self.post(name="source.txt")).status_code, 415)
        self.assertEqual(self.calls, [])

    async def test_private_routes_authenticate_before_reading_request_content(self):
        async def content():
            self.fail("An unauthorized request must be rejected before consuming its body")
            yield b""

        response = await self.client.post("/preview/pdf", content=content())
        self.assertEqual(response.status_code, 401)
        self.assertEqual(response.headers["www-authenticate"], "Bearer")

    async def test_preview_preserves_page_errors_and_queue_backpressure(self):
        from app.docling_workers import DoclingWorkerError
        for code, expected in (("PDF_PAGE_INVALID", 422), ("PDF_TOO_MANY_PAGES", 422),
                               ("PDF_PASSWORD_PROTECTED", 422), ("DOCLING_PARSE_QUEUE_FULL", 429)):
            self.error = DoclingWorkerError(code, "preview", "Fixture")
            result = await self.post()
            self.assertEqual(result.status_code, expected)
            self.assertEqual(result.json()["detail"], code)


if __name__ == "__main__":
    unittest.main()
