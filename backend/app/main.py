from contextlib import asynccontextmanager
import hashlib
import hmac
import os
import threading
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import Dict, Optional

from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware

from app.pricing import (
    CURRENCIES,
    MATERIAL_DENSITIES,
    PRINTER_PROFILES,
    ModelValidationError,
    validate_model_bytes,
)
from app.slice_queue import CURA_BIN, SliceJobQueue, SliceJobRequest, SlicerError

MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_BYTES", str(50 * 1024 * 1024)))
RATE_LIMIT_PER_MIN = int(os.getenv("RATE_LIMIT_PER_MIN", "25"))
ADMIN_PRICING_KEY = os.getenv("ADMIN_PRICING_KEY", "")

slice_queue = SliceJobQueue()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    slice_queue.ensure_started()
    try:
        yield
    finally:
        await slice_queue.shutdown()


app = FastAPI(title="PrintCost Slicer API", version="5.0.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv("CORS_ORIGINS", "*").split(","),
    allow_methods=["*"],
    allow_headers=["*"],
)

_rate_lock = threading.Lock()
_rate_hits: Dict[str, deque] = defaultdict(deque)


def check_rate_limit(client_ip: str) -> None:
    if RATE_LIMIT_PER_MIN <= 0:
        return
    now = time.monotonic()
    with _rate_lock:
        q = _rate_hits[client_ip]
        while q and now - q[0] > 60.0:
            q.popleft()
        if len(q) >= RATE_LIMIT_PER_MIN:
            raise HTTPException(429, "Rate limit exceeded. Please retry in one minute.")
        q.append(now)


async def _build_slice_request(
    request: Request,
    file: UploadFile,
    material: str,
    layerHeight: float,
    infill: float,
    walls: int,
    supports: bool,
    supportAngle: float,
    printer: str,
    currency: str,
    tier: str,
    quantity: int,
    deliveryEnabled: bool,
    taxRatePct: float,
    failureRiskPct: float,
    filamentPerKg: Optional[float],
    machinePerHour: Optional[float],
    labor: Optional[float],
    markup: Optional[float],
    delivery: Optional[float],
    x_admin_key: Optional[str],
) -> SliceJobRequest:
    client_ip = request.client.host if request.client else "unknown"
    check_rate_limit(client_ip)

    ext = Path(file.filename or "").suffix.lower()
    if ext not in {".stl", ".3mf", ".obj"}:
        raise HTTPException(400, "Unsupported model format")

    mat_key = material if material in MATERIAL_DENSITIES else "PLA"
    is_resin = mat_key.endswith("_RESIN") or printer == "sla_resin"
    layer_h = (
        max(0.025, min(0.10, float(layerHeight)))
        if is_resin
        else max(0.06, min(0.36, float(layerHeight)))
    )
    infill_pct = max(0.0, min(100.0, float(infill)))
    wall_count = max(1, min(10, int(walls)))
    sup_angle = max(25.0, min(80.0, float(supportAngle)))

    chunks = []
    total_read = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total_read += len(chunk)
        if total_read > MAX_UPLOAD_BYTES:
            raise HTTPException(
                413, f"File exceeds {MAX_UPLOAD_BYTES // (1024 * 1024)} MB limit."
            )
        chunks.append(chunk)
    data = b"".join(chunks)

    try:
        validate_model_bytes(ext, data)
    except ModelValidationError as exc:
        raise HTTPException(exc.status_code, exc.detail)

    model_sha256 = hashlib.sha256(data).hexdigest()

    is_admin = bool(
        ADMIN_PRICING_KEY
        and x_admin_key
        and hmac.compare_digest(x_admin_key, ADMIN_PRICING_KEY)
    )
    admin_overrides = (
        {
            "filamentPerKg": filamentPerKg,
            "machinePerHour": machinePerHour,
            "labor": labor,
            "markup": markup,
            "delivery": delivery,
        }
        if is_admin
        else None
    )

    return SliceJobRequest(
        ext=ext,
        data=data,
        model_sha256=model_sha256,
        material=mat_key,
        layer_height=layer_h,
        infill=infill_pct,
        walls=wall_count,
        supports=supports,
        support_angle=sup_angle,
        printer=printer,
        currency=currency,
        tier=tier,
        quantity=quantity,
        delivery_enabled=deliveryEnabled,
        tax_rate_pct=taxRatePct,
        failure_risk_pct=failureRiskPct,
        admin_overrides=admin_overrides,
    )


@app.get("/health")
def health():
    return {
        "ok": True,
        "engine": CURA_BIN,
        "max_upload_bytes": MAX_UPLOAD_BYTES,
        "currencies": list(CURRENCIES.keys()),
        "printers": list(PRINTER_PROFILES.keys()),
        "queue": slice_queue.queue_stats(),
    }


@app.get("/api/printers")
def list_printers():
    return {"printers": list(PRINTER_PROFILES.values())}


@app.post("/api/slice/jobs", status_code=202)
async def enqueue_slice_job(
    request: Request,
    file: UploadFile = File(...),
    material: str = Form("PLA"),
    layerHeight: float = Form(0.2),
    infill: float = Form(20),
    walls: int = Form(3),
    supports: bool = Form(True),
    supportAngle: float = Form(55),
    printer: str = Form("auto"),
    currency: str = Form("IRR"),
    tier: str = Form("standard"),
    quantity: int = Form(1),
    deliveryEnabled: bool = Form(False),
    taxRatePct: float = Form(0.0),
    failureRiskPct: float = Form(5.0),
    filamentPerKg: Optional[float] = Form(None),
    machinePerHour: Optional[float] = Form(None),
    labor: Optional[float] = Form(None),
    markup: Optional[float] = Form(None),
    delivery: Optional[float] = Form(None),
    x_admin_key: Optional[str] = Header(None),
):
    req = await _build_slice_request(
        request, file, material, layerHeight, infill, walls, supports, supportAngle,
        printer, currency, tier, quantity, deliveryEnabled, taxRatePct, failureRiskPct,
        filamentPerKg, machinePerHour, labor, markup, delivery, x_admin_key,
    )
    job = await slice_queue.enqueue(req)
    return {
        "job_id": job.job_id,
        "status": job.status,
        "printer": job.printer,
        "cached": job.cached,
        "result": job.result,
    }


@app.get("/api/slice/jobs/{job_id}")
def get_slice_job(job_id: str):
    job = slice_queue.get_job(job_id)
    if not job:
        raise HTTPException(404, "Slice job not found.")
    return {
        "job_id": job.job_id,
        "status": job.status,
        "printer": job.printer,
        "cached": job.cached,
        "result": job.result,
        "error": job.error,
    }


@app.post("/api/slice")
async def slice_model(
    request: Request,
    file: UploadFile = File(...),
    material: str = Form("PLA"),
    layerHeight: float = Form(0.2),
    infill: float = Form(20),
    walls: int = Form(3),
    supports: bool = Form(True),
    supportAngle: float = Form(55),
    printer: str = Form("auto"),
    currency: str = Form("IRR"),
    tier: str = Form("standard"),
    quantity: int = Form(1),
    deliveryEnabled: bool = Form(False),
    taxRatePct: float = Form(0.0),
    failureRiskPct: float = Form(5.0),
    filamentPerKg: Optional[float] = Form(None),
    machinePerHour: Optional[float] = Form(None),
    labor: Optional[float] = Form(None),
    markup: Optional[float] = Form(None),
    delivery: Optional[float] = Form(None),
    x_admin_key: Optional[str] = Header(None),
):
    req = await _build_slice_request(
        request, file, material, layerHeight, infill, walls, supports, supportAngle,
        printer, currency, tier, quantity, deliveryEnabled, taxRatePct, failureRiskPct,
        filamentPerKg, machinePerHour, labor, markup, delivery, x_admin_key,
    )
    try:
        return await slice_queue.run_and_wait(req)
    except SlicerError as exc:
        raise HTTPException(exc.status_code, exc.detail)
