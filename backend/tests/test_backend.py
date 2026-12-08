import asyncio
import hashlib
import struct
import tempfile
import unittest
from pathlib import Path

from app.pricing import (
    ModelValidationError,
    calculate_authoritative_quote,
    compute_stl_mesh_stats,
    compute_stl_volume_cm3,
    estimate_resin_slicing,
    extract_gcode_preview_slices,
    parse_gcode,
    route_printer_for_dimensions,
    validate_model_bytes,
)
from app.slice_queue import SliceJobQueue, SliceJobRequest


def make_box_binary_stl(wx: float, wy: float, wz: float) -> bytes:
    tris = [
        ((0, 0, 0), (0, wy, 0), (wx, wy, 0)),
        ((0, 0, 0), (wx, wy, 0), (wx, 0, 0)),
        ((0, 0, wz), (wx, 0, wz), (wx, wy, wz)),
        ((0, 0, wz), (wx, wy, wz), (0, wy, wz)),
        ((0, 0, 0), (wx, 0, 0), (wx, 0, wz)),
        ((0, 0, 0), (wx, 0, wz), (0, 0, wz)),
        ((0, wy, 0), (0, wy, wz), (wx, wy, wz)),
        ((0, wy, 0), (wx, wy, wz), (wx, wy, 0)),
        ((0, 0, 0), (0, 0, wz), (0, wy, wz)),
        ((0, 0, 0), (0, wy, wz), (0, wy, 0)),
        ((wx, 0, 0), (wx, wy, 0), (wx, wy, wz)),
        ((wx, 0, 0), (wx, wy, wz), (wx, 0, wz)),
    ]
    buf = bytearray(b"test stl" + b"\x00" * 72)
    buf.extend(struct.pack("<I", len(tris)))
    for v0, v1, v2 in tris:
        buf.extend(struct.pack("<12fH", 0, 0, 0, *v0, *v1, *v2, 0))
    return bytes(buf)


class BackendCommercialTests(unittest.TestCase):
    def test_stl_validation_and_volume(self):
        stl = make_box_binary_stl(10, 10, 10)
        validate_model_bytes(".stl", stl)
        self.assertAlmostEqual(compute_stl_volume_cm3(stl), 1.0, places=4)

        with self.assertRaises(ModelValidationError) as ctx:
            validate_model_bytes(".stl", b"not a real stl file")
        self.assertEqual(ctx.exception.status_code, 400)

        with self.assertRaises(ModelValidationError) as ctx3:
            validate_model_bytes(".3mf", b"corrupt zip bytes")
        self.assertEqual(ctx3.exception.status_code, 400)

        validate_model_bytes(".obj", b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n")
        with self.assertRaises(ModelValidationError):
            validate_model_bytes(".obj", b"hello world without geometry")

    def test_gcode_support_parsing(self):
        sample_gcode = "\n".join(
            [
                ";TIME:3600",
                ";Filament used: 10.0m",
                ";Filament used: 30.0g",
                ";LAYER_COUNT:50",
                "M82",
                ";TYPE:WALL-OUTER",
                "G1 X10 Y10 E20.0",
                ";TYPE:SUPPORT",
                "G1 X20 Y20 E30.0",
            ]
        )
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "print.gcode"
            p.write_text(sample_gcode)
            sec, grams, sup_g, layers = parse_gcode(p)
            self.assertEqual(sec, 3600)
            self.assertAlmostEqual(grams, 30.0)
            self.assertAlmostEqual(sup_g, 10.0)
            self.assertEqual(layers, 50)

    def test_authoritative_pricing_min_floor_batch_and_tax(self):
        tiny = calculate_authoritative_quote(
            weight_g=2.0,
            print_time_sec=600,
            material="PLA",
            currency="IRR",
            tier="standard",
            quantity=1,
            delivery_enabled=False,
            tax_rate_pct=9.0,
            failure_risk_pct=5.0,
        )
        self.assertTrue(tiny["min_order_applied"])
        self.assertAlmostEqual(tiny["total"], 250000 * 1.09, places=2)

        batch = calculate_authoritative_quote(
            weight_g=40.0,
            print_time_sec=7200,
            material="PETG",
            currency="USD",
            tier="standard",
            quantity=10,
            delivery_enabled=True,
            tax_rate_pct=10.0,
            failure_risk_pct=5.0,
        )
        self.assertEqual(batch["batch_discount_pct"], 10.0)
        self.assertFalse(batch["min_order_applied"])
        self.assertGreater(batch["batch_discount"], 0)
        self.assertGreater(batch["tax_amount"], 0)
        self.assertAlmostEqual(batch["unit_price"], batch["total"] / 10.0, places=6)

    def test_multi_printer_and_resin_routing(self):
        # Small FDM auto-routes to generic_fdm_220
        p1, _ = route_printer_for_dimensions({"x": 100, "y": 80, "z": 60}, "auto", "PLA")
        self.assertEqual(p1, "generic_fdm_220")

        # Oversized FDM (>220mm) auto-routes to large_fdm_350
        p2, note = route_printer_for_dimensions({"x": 280, "y": 240, "z": 280}, "auto", "PETG")
        self.assertEqual(p2, "large_fdm_350")
        self.assertIsNotNone(note)

        # Resin material routes to sla_resin
        p3, _ = route_printer_for_dimensions({"x": 40, "y": 60, "z": 40}, "auto", "TOUGH_RESIN")
        self.assertEqual(p3, "sla_resin")

        stats = compute_stl_mesh_stats(make_box_binary_stl(40, 50, 40))
        sec, grams, sup_g, layers = estimate_resin_slicing(stats, "TOUGH_RESIN", 0.05, True)
        self.assertEqual(layers, 1000)
        self.assertGreater(sec, 900)
        self.assertGreater(grams, sup_g)

    def test_queued_sla_worker_and_dedup_cache(self):
        async def run_flow():
            q = SliceJobQueue(worker_count=1, db_path=None)
            stl = make_box_binary_stl(30, 40, 30)
            req = SliceJobRequest(
                ext=".stl",
                data=stl,
                model_sha256=hashlib.sha256(stl).hexdigest(),
                material="STANDARD_RESIN",
                layer_height=0.05,
                infill=100,
                walls=3,
                supports=True,
                support_angle=55,
                printer="sla_resin",
                currency="USD",
                tier="standard",
                quantity=2,
                delivery_enabled=False,
                tax_rate_pct=0,
                failure_risk_pct=5,
            )
            first = await q.run_and_wait(req)
            self.assertEqual(first["printer"], "sla_resin")
            self.assertFalse(first["cached"])
            self.assertGreater(first["total"], 0)

            second = await q.run_and_wait(req)
            self.assertTrue(second["cached"])
            self.assertEqual(second["total"], first["total"])
            await q.shutdown()

        asyncio.run(run_flow())

    def test_sqlite_job_persistence_and_gcode_toolpaths(self):
        sample_gcode = "\n".join(
            [
                ";LAYER:0",
                "G0 X0 Y0 Z0.2",
                ";TYPE:WALL-OUTER",
                "G1 X20 Y0 E1.0",
                "G1 X20 Y20 E2.0",
                ";TYPE:FILL",
                "G1 X2 Y2 E2.4",
                ";TYPE:SUPPORT",
                "G1 X25 Y5 E2.8",
            ]
        )
        with tempfile.TemporaryDirectory() as td:
            gcode_path = Path(td) / "preview.gcode"
            gcode_path.write_text(sample_gcode)
            slices = extract_gcode_preview_slices(gcode_path)
            self.assertEqual(len(slices), 1)
            self.assertAlmostEqual(slices[0]["z_mm"], 0.2)
            kinds = {seg[4] for seg in slices[0]["segments"]}
            self.assertEqual(kinds, {"wall", "infill", "support"})

            db_path = Path(td) / "jobs.sqlite3"
            stl = make_box_binary_stl(25, 25, 25)
            req = SliceJobRequest(
                ext=".stl",
                data=stl,
                model_sha256=hashlib.sha256(stl).hexdigest(),
                material="TOUGH_RESIN",
                layer_height=0.05,
                infill=100,
                walls=3,
                supports=False,
                support_angle=55,
                printer="sla_resin",
                currency="USD",
                tier="standard",
                quantity=1,
                delivery_enabled=False,
                tax_rate_pct=0,
                failure_risk_pct=5,
            )

            async def run_first():
                q1 = SliceJobQueue(worker_count=1, db_path=db_path)
                job = await q1.enqueue(req)
                await job.wait_done()
                await q1.shutdown()
                return job.job_id

            job_id = asyncio.run(run_first())
            q2 = SliceJobQueue(worker_count=1, db_path=db_path)
            restored = q2.get_job(job_id)
            self.assertIsNotNone(restored)
            assert restored is not None
            self.assertEqual(restored.status, "completed")
            self.assertGreater(len(q2._geometry_cache), 0)


if __name__ == "__main__":
    unittest.main()
