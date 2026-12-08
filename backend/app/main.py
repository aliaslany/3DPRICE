import asyncio
import hashlib
import hmac
import os
import shutil
import subprocess
import tempfile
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
    ModelValidationError,
    calculate_authoritative_quote,
    compute_stl_volume_cm3,
    parse_gcode,
    validate_model_bytes,
)

app = FastAPI(title="PrintCost Slicer API", version="4.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv("CORS_ORIGINS", "*").split(","),
    allow_methods=["*"],
    allow_headers=["*"],
)

CURA = os.getenv("CURA_ENGINE", "CuraEngine")
PROFILE = Path(__file__).resolve().parents[1] / "profiles" / "generic_fdm_220.json"
MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_BYTES", str(50 * 1024 * 1024)))
RATE_LIMIT_PER_MIN = int(os.getenv("RATE_LIMIT_PER_MIN", "25"))
MAX_CONCURRENT_SLICES = int(os.getenv("MAX_CONCURRENT_SLICES", "2"))
ADMIN_PRICING_KEY = os.getenv("ADMIN_PRICING_KEY", "")

SLICE_SEMAPHORE = asyncio.Semaphore(max(1, MAX_CONCURRENT_SLICES))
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


@app.get("/health")
def health():
    return {
        "ok": True,
        "engine": CURA,
        "max_upload_bytes": MAX_UPLOAD_BYTES,
        "currencies": list(CURRENCIES.keys()),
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
    printer: str = Form("generic_fdm_220"),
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
    client_ip = request.client.host if request.client else "unknown"
    check_rate_limit(client_ip)

    ext = Path(file.filename or "").suffix.lower()
    if ext not in {".stl", ".3mf", ".obj"}:
        raise HTTPException(400, "Unsupported model format")

    mat_key = material if material in MATERIAL_DENSITIES else "PLA"
    layer_h = max(0.06, min(0.32, float(layerHeight)))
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
    volume_cm3 = compute_stl_volume_cm3(data) if ext == ".stl" else 0.0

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

    if not shutil.which(CURA):
        raise HTTPException(503, "CuraEngine is not installed on the slicer server.")

    tmp = Path(tempfile.mkdtemp(prefix="printcost_"))
    try:
        src = tmp / ("model" + ext)
        out = tmp / "print.gcode"
        src.write_bytes(data)

        cmd = [
            CURA,
            "slice",
            "-j",
            str(PROFILE),
            "-l",
            str(src),
            "-o",
            str(out),
            "-s",
            f"layer_height={layer_h}",
            "-s",
            f"infill_sparse_density={infill_pct}",
            "-s",
            f"wall_line_count={wall_count}",
            "-s",
            f"support_enable={'True' if supports else 'False'}",
            "-s",
            f"support_angle={sup_angle}",
        ]

        async with SLICE_SEMAPHORE:
            result = await asyncio.to_thread(
                subprocess.run,
                cmd,
                capture_output=True,
                text=True,
                timeout=180,
            )

        if result.returncode != 0:
            raise HTTPException(422, result.stderr[-4000:] or "CuraEngine slicing failed")

        seconds, grams, support_grams, layers = parse_gcode(
            out, MATERIAL_DENSITIES[mat_key]
        )

        quote = calculate_authoritative_quote(
            weight_g=grams,
            print_time_sec=seconds,
            material=mat_key,
            currency=currency,
            tier=tier,
            quantity=quantity,
            delivery_enabled=deliveryEnabled,
            tax_rate_pct=taxRatePct,
            failure_risk_pct=failureRiskPct,
            admin_overrides=admin_overrides,
        )

        return {
            "volume_cm3": volume_cm3,
            "weight_g": grams,
            "model_weight_g": max(0.0, grams - support_grams),
            "support_weight_g": support_grams,
            "print_time_sec": seconds,
            "layers": layers,
            "model_sha256": model_sha256,
            "pricing_authoritative": not is_admin,
            "warnings": [],
            **quote,
        }
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
