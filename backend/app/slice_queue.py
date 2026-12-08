from __future__ import annotations

import asyncio
import hashlib
import os
import shutil
import subprocess
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from app.pricing import (
    MATERIAL_DENSITIES,
    PRINTER_PROFILES,
    calculate_authoritative_quote,
    compute_stl_mesh_stats,
    estimate_resin_slicing,
    parse_gcode,
    route_printer_for_dimensions,
)

try:
    import resource
except ImportError:  # pragma: no cover - non-POSIX fallback
    resource = None  # type: ignore


CURA_BIN = os.getenv("CURA_ENGINE", "CuraEngine")
PROFILES_DIR = Path(__file__).resolve().parents[1] / "profiles"
SLICE_MAX_CPU_SEC = int(os.getenv("SLICE_MAX_CPU_SEC", "120"))
SLICE_MAX_RAM_BYTES = int(os.getenv("SLICE_MAX_RAM_MB", "2048")) * 1024 * 1024
SLICE_MAX_FILE_BYTES = int(os.getenv("SLICE_MAX_FILE_MB", "256")) * 1024 * 1024
SLICE_WORKERS = max(1, int(os.getenv("SLICE_WORKERS", "2")))
MAX_JOB_HISTORY = 250


class SlicerError(Exception):
    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


@dataclass
class SliceJobRequest:
    ext: str
    data: bytes
    model_sha256: str
    material: str
    layer_height: float
    infill: float
    walls: int
    supports: bool
    support_angle: float
    printer: str
    currency: str
    tier: str
    quantity: int
    delivery_enabled: bool
    tax_rate_pct: float
    failure_risk_pct: float
    admin_overrides: Optional[dict] = None


@dataclass
class SliceJob:
    job_id: str
    status: str  # queued | slicing | completed | failed
    printer: str
    created_at: float
    updated_at: float
    cached: bool = False
    result: Optional[dict] = None
    error: Optional[str] = None
    status_code: int = 200
    done_event: asyncio.Event = field(default_factory=asyncio.Event, repr=False)


def _sandbox_preexec() -> None:
    """Apply OS-level CPU, memory, file-size, and session isolation to CuraEngine."""
    if os.name != "posix" or resource is None:
        return
    try:
        os.setsid()
    except OSError:
        pass
    for limit_name, value in (
        (resource.RLIMIT_CORE, 0),
        (resource.RLIMIT_CPU, SLICE_MAX_CPU_SEC),
        (resource.RLIMIT_FSIZE, SLICE_MAX_FILE_BYTES),
        (resource.RLIMIT_AS, SLICE_MAX_RAM_BYTES),
    ):
        try:
            resource.setrlimit(limit_name, (value, value))
        except (ValueError, OSError):
            # Some containers cap hard limits below requested soft limit
            continue


def _execute_cura_sandboxed(
    profile_path: Path,
    src_path: Path,
    out_path: Path,
    layer_h: float,
    infill_pct: float,
    wall_count: int,
    supports: bool,
    sup_angle: float,
) -> subprocess.CompletedProcess:
    cmd = [
        CURA_BIN,
        "slice",
        "-j",
        str(profile_path),
        "-l",
        str(src_path),
        "-o",
        str(out_path),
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
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=SLICE_MAX_CPU_SEC + 15,
        shell=False,
        preexec_fn=_sandbox_preexec if os.name == "posix" else None,
        env={"PATH": os.getenv("PATH", "/usr/local/bin:/usr/bin:/bin"), "HOME": str(src_path.parent)},
    )


def _slice_cache_key(req: SliceJobRequest, routed_printer: str) -> str:
    raw = "|".join(
        [
            req.model_sha256,
            routed_printer,
            req.material,
            f"{req.layer_height:.3f}",
            f"{req.infill:.1f}",
            str(req.walls),
            "1" if req.supports else "0",
            f"{req.support_angle:.1f}",
        ]
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


class SliceJobQueue:
    """Async queued worker pool for sandboxed FDM CuraEngine & MSLA Resin slicing."""

    def __init__(self, worker_count: int = SLICE_WORKERS):
        self.worker_count = max(1, worker_count)
        self._queue: asyncio.Queue[Tuple[str, SliceJobRequest]] = asyncio.Queue()
        self._jobs: Dict[str, SliceJob] = {}
        self._geometry_cache: Dict[str, dict] = {}
        self._workers: List[asyncio.Task] = []
        self._started = False

    def ensure_started(self) -> None:
        if self._started:
            return
        self._started = True
        for idx in range(self.worker_count):
            task = asyncio.create_task(self._worker_loop(idx))
            self._workers.append(task)

    async def shutdown(self) -> None:
        for task in self._workers:
            task.cancel()
        if self._workers:
            await asyncio.gather(*self._workers, return_exceptions=True)
        self._workers.clear()
        self._started = False

    def _prune_old_jobs(self) -> None:
        if len(self._jobs) <= MAX_JOB_HISTORY:
            return
        ordered = sorted(self._jobs.values(), key=lambda j: j.created_at)
        for old in ordered[: len(self._jobs) - MAX_JOB_HISTORY]:
            if old.status in {"completed", "failed"}:
                self._jobs.pop(old.job_id, None)

    def get_job(self, job_id: str) -> Optional[SliceJob]:
        return self._jobs.get(job_id)

    def queue_stats(self) -> dict:
        return {
            "workers": self.worker_count,
            "pending": self._queue.qsize(),
            "jobs_tracked": len(self._jobs),
            "cached_slices": len(self._geometry_cache),
        }

    async def enqueue(self, req: SliceJobRequest) -> SliceJob:
        self.ensure_started()
        self._prune_old_jobs()

        stats = compute_stl_mesh_stats(req.data) if req.ext == ".stl" else {"volume_cm3": 0.0, "dims_mm": {"x": 0.0, "y": 0.0, "z": 0.0}}
        routed_printer, route_note = route_printer_for_dimensions(
            stats["dims_mm"], req.printer, req.material
        )
        cache_key = _slice_cache_key(req, routed_printer)
        job_id = f"SL-{uuid.uuid4().hex[:10].upper()}"
        now = time.time()

        cached_geom = self._geometry_cache.get(cache_key)
        if cached_geom is not None:
            result = self._build_response(req, routed_printer, route_note, cached_geom, cached=True)
            job = SliceJob(
                job_id=job_id,
                status="completed",
                printer=routed_printer,
                created_at=now,
                updated_at=now,
                cached=True,
                result=result,
            )
            job.done_event.set()
            self._jobs[job_id] = job
            return job

        job = SliceJob(
            job_id=job_id,
            status="queued",
            printer=routed_printer,
            created_at=now,
            updated_at=now,
        )
        self._jobs[job_id] = job
        await self._queue.put((job_id, req))
        return job

    async def run_and_wait(self, req: SliceJobRequest) -> dict:
        job = await self.enqueue(req)
        await job.done_event.wait()
        if job.status == "failed":
            raise SlicerError(job.status_code, job.error or "Slicing failed.")
        assert job.result is not None
        return job.result

    def _build_response(
        self,
        req: SliceJobRequest,
        routed_printer: str,
        route_note: Optional[str],
        geom_metrics: dict,
        cached: bool,
    ) -> dict:
        quote = calculate_authoritative_quote(
            weight_g=geom_metrics["weight_g"],
            print_time_sec=geom_metrics["print_time_sec"],
            material=req.material,
            currency=req.currency,
            tier=req.tier,
            quantity=req.quantity,
            delivery_enabled=req.delivery_enabled,
            tax_rate_pct=req.tax_rate_pct,
            failure_risk_pct=req.failure_risk_pct,
            printer=routed_printer,
            admin_overrides=req.admin_overrides,
        )
        warnings: List[str] = []
        if route_note:
            warnings.append(route_note)
        return {
            "volume_cm3": geom_metrics["volume_cm3"],
            "dims_mm": geom_metrics["dims_mm"],
            "weight_g": geom_metrics["weight_g"],
            "model_weight_g": max(0.0, geom_metrics["weight_g"] - geom_metrics["support_weight_g"]),
            "support_weight_g": geom_metrics["support_weight_g"],
            "print_time_sec": geom_metrics["print_time_sec"],
            "layers": geom_metrics["layers"],
            "model_sha256": req.model_sha256,
            "pricing_authoritative": req.admin_overrides is None,
            "cached": cached,
            "warnings": warnings,
            **quote,
        }

    async def _process_job(self, job: SliceJob, req: SliceJobRequest) -> None:
        job.status = "slicing"
        job.updated_at = time.time()

        stats = (
            compute_stl_mesh_stats(req.data)
            if req.ext == ".stl"
            else {"volume_cm3": 0.0, "dims_mm": {"x": 0.0, "y": 0.0, "z": 0.0}}
        )
        routed_printer, route_note = route_printer_for_dimensions(
            stats["dims_mm"], req.printer, req.material
        )
        job.printer = routed_printer
        cache_key = _slice_cache_key(req, routed_printer)

        if PRINTER_PROFILES[routed_printer]["process"] == "SLA":
            seconds, grams, support_grams, layers = estimate_resin_slicing(
                stats, req.material, req.layer_height, req.supports
            )
            geom_metrics = {
                "volume_cm3": stats["volume_cm3"],
                "dims_mm": stats["dims_mm"],
                "weight_g": grams,
                "support_weight_g": support_grams,
                "print_time_sec": seconds,
                "layers": layers,
            }
            self._geometry_cache[cache_key] = geom_metrics
            job.result = self._build_response(req, routed_printer, route_note, geom_metrics, cached=False)
            job.status = "completed"
            job.updated_at = time.time()
            return

        if not shutil.which(CURA_BIN):
            raise SlicerError(503, "CuraEngine is not installed on the slicer server.")

        profile_file = PRINTER_PROFILES[routed_printer]["profile_file"]
        profile_path = PROFILES_DIR / profile_file
        if not profile_path.exists():
            profile_path = PROFILES_DIR / "generic_fdm_220.json"

        tmp = Path(tempfile.mkdtemp(prefix="printcost_"))
        try:
            os.chmod(tmp, 0o700)
            src = tmp / ("model" + req.ext)
            out = tmp / "print.gcode"
            src.write_bytes(req.data)

            proc = await asyncio.to_thread(
                _execute_cura_sandboxed,
                profile_path,
                src,
                out,
                req.layer_height,
                req.infill,
                req.walls,
                req.supports,
                req.support_angle,
            )

            if proc.returncode != 0:
                raise SlicerError(422, proc.stderr[-4000:] or "CuraEngine slicing failed")

            density = MATERIAL_DENSITIES.get(req.material, 1.24)
            seconds, grams, support_grams, layers = parse_gcode(out, density)
            geom_metrics = {
                "volume_cm3": stats["volume_cm3"],
                "dims_mm": stats["dims_mm"],
                "weight_g": grams,
                "support_weight_g": support_grams,
                "print_time_sec": seconds,
                "layers": layers,
            }
            self._geometry_cache[cache_key] = geom_metrics
            job.result = self._build_response(req, routed_printer, route_note, geom_metrics, cached=False)
            job.status = "completed"
            job.updated_at = time.time()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    async def _worker_loop(self, _worker_idx: int) -> None:
        while True:
            job_id, req = await self._queue.get()
            job = self._jobs.get(job_id)
            if job is None:
                self._queue.task_done()
                continue
            try:
                await self._process_job(job, req)
            except SlicerError as exc:
                job.status = "failed"
                job.status_code = exc.status_code
                job.error = exc.detail
                job.updated_at = time.time()
            except subprocess.TimeoutExpired:
                job.status = "failed"
                job.status_code = 504
                job.error = "Slicing exceeded sandboxed CPU time limit."
                job.updated_at = time.time()
            except Exception as exc:
                job.status = "failed"
                job.status_code = 500
                job.error = str(exc) or "Unexpected slicer error."
                job.updated_at = time.time()
            finally:
                job.done_event.set()
                self._queue.task_done()
