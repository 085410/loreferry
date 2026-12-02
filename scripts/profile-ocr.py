"""Profile a local PDF using the same converter configuration as the service."""
import json
import sys
import time
import faulthandler
faulthandler.dump_traceback_later(120, exit=True)
from pathlib import Path
from docling.datamodel.settings import settings
from app.parsers import _build_docling_converter
from app.docling_models import get_docling_artifacts_path

settings.debug.profile_pipeline_timings = True
converter = _build_docling_converter(get_docling_artifacts_path())
start = time.perf_counter()
result = converter.convert(Path(sys.argv[1]))
print(json.dumps({"milliseconds":round(1000*(time.perf_counter()-start)), "stages_ms":{
    k:round(1000*sum(v.times)) for k,v in result.timings.items()
}}))
