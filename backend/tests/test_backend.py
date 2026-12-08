import struct
import tempfile
import unittest
from pathlib import Path

from app.pricing import (
    ModelValidationError,
    calculate_authoritative_quote,
    compute_stl_volume_cm3,
    parse_gcode,
    validate_model_bytes,
)


def make_unit_cube_binary_stl() -> bytes:
    tris = [
        ((0, 0, 0), (0, 10, 0), (10, 10, 0)),
        ((0, 0, 0), (10, 10, 0), (10, 0, 0)),
        ((0, 0, 10), (10, 0, 10), (10, 10, 10)),
        ((0, 0, 10), (10, 10, 10), (0, 10, 10)),
        ((0, 0, 0), (10, 0, 0), (10, 0, 10)),
        ((0, 0, 0), (10, 0, 10), (0, 0, 10)),
        ((0, 10, 0), (0, 10, 10), (10, 10, 10)),
        ((0, 10, 0), (10, 10, 10), (10, 10, 0)),
        ((0, 0, 0), (0, 0, 10), (0, 10, 10)),
        ((0, 0, 0), (0, 10, 10), (0, 10, 0)),
        ((10, 0, 0), (10, 10, 0), (10, 10, 10)),
        ((10, 0, 0), (10, 10, 10), (10, 0, 10)),
    ]
    buf = bytearray(b"test stl" + b"\x00" * 72)
    buf.extend(struct.pack("<I", len(tris)))
    for v0, v1, v2 in tris:
        buf.extend(struct.pack("<12fH", 0, 0, 0, *v0, *v1, *v2, 0))
    return bytes(buf)


class BackendCommercialTests(unittest.TestCase):
    def test_stl_validation_and_volume(self):
        stl = make_unit_cube_binary_stl()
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


if __name__ == "__main__":
    unittest.main()
