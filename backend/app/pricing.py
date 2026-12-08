from __future__ import annotations

import io
import math
import re
import struct
import zipfile
from pathlib import Path
from typing import Dict, Optional, Tuple


class ModelValidationError(Exception):
    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


MATERIAL_DENSITIES: Dict[str, float] = {
    "PLA": 1.24,
    "PETG": 1.27,
    "ABS": 1.04,
    "TPU": 1.21,
}

# Authoritative server-side rates synchronized with frontend/src/data/catalog.ts
CURRENCIES: Dict[str, dict] = {
    "IRR": {
        "filamentPerKg": {"PLA": 900000, "PETG": 1100000, "ABS": 1050000, "TPU": 1450000},
        "machinePerHour": 65000,
        "labor": 150000,
        "delivery": 120000,
        "minOrderFee": 250000,
    },
    "USD": {
        "filamentPerKg": {"PLA": 22, "PETG": 26, "ABS": 27, "TPU": 35},
        "machinePerHour": 4.5,
        "labor": 5.5,
        "delivery": 8.5,
        "minOrderFee": 12.0,
    },
    "EUR": {
        "filamentPerKg": {"PLA": 21, "PETG": 24.5, "ABS": 25.5, "TPU": 33},
        "machinePerHour": 4.2,
        "labor": 5.0,
        "delivery": 7.9,
        "minOrderFee": 11.0,
    },
    "GBP": {
        "filamentPerKg": {"PLA": 18.5, "PETG": 21.5, "ABS": 22.5, "TPU": 29},
        "machinePerHour": 3.6,
        "labor": 4.5,
        "delivery": 6.5,
        "minOrderFee": 9.5,
    },
    "CAD": {
        "filamentPerKg": {"PLA": 30, "PETG": 35, "ABS": 37, "TPU": 48},
        "machinePerHour": 6.2,
        "labor": 7.5,
        "delivery": 11.5,
        "minOrderFee": 16.0,
    },
    "AED": {
        "filamentPerKg": {"PLA": 82, "PETG": 96, "ABS": 100, "TPU": 130},
        "machinePerHour": 17,
        "labor": 20,
        "delivery": 30,
        "minOrderFee": 45.0,
    },
    "TRY": {
        "filamentPerKg": {"PLA": 780, "PETG": 920, "ABS": 960, "TPU": 1240},
        "machinePerHour": 155,
        "labor": 190,
        "delivery": 180,
        "minOrderFee": 420.0,
    },
    "JPY": {
        "filamentPerKg": {"PLA": 3400, "PETG": 4000, "ABS": 4200, "TPU": 5400},
        "machinePerHour": 690,
        "labor": 850,
        "delivery": 1100,
        "minOrderFee": 1800.0,
    },
}

SHOP_TIERS: Dict[str, dict] = {
    "maker": {"machineMultiplier": 0.72, "laborMultiplier": 0.65, "defaultMarkup": 15.0},
    "standard": {"machineMultiplier": 1.0, "laborMultiplier": 1.0, "defaultMarkup": 25.0},
    "express": {"machineMultiplier": 1.45, "laborMultiplier": 1.35, "defaultMarkup": 38.0},
}


def validate_model_bytes(ext: str, data: bytes) -> None:
    if not data:
        raise ModelValidationError(400, "Empty model file.")

    if ext == ".stl":
        if len(data) >= 84:
            tri_count = struct.unpack("<I", data[80:84])[0]
            if 84 + tri_count * 50 == len(data) and tri_count > 0:
                return
        head = data[:256].lstrip().lower()
        if head.startswith(b"solid") and b"facet" in data[:8192].lower():
            return
        raise ModelValidationError(
            400, "Invalid STL payload: expected binary or ASCII STL mesh."
        )

    if ext == ".3mf":
        if not data.startswith(b"PK\x03\x04"):
            raise ModelValidationError(400, "Invalid 3MF payload: expected ZIP archive.")
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                names = [n.lower() for n in zf.namelist()]
                if not any(n.endswith(".model") for n in names):
                    raise ModelValidationError(
                        400, "Invalid 3MF archive: missing .model entry."
                    )
        except zipfile.BadZipFile:
            raise ModelValidationError(400, "Corrupt 3MF archive.")
        return

    if ext == ".obj":
        try:
            sample = data[:16384].decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            raise ModelValidationError(
                400, "Invalid OBJ file: expected UTF-8 text geometry."
            )
        if not re.search(r"^(?:v|vt|vn|f)\s+", sample, re.M):
            raise ModelValidationError(
                400, "Invalid OBJ file: no vertex or face directives found."
            )
        return

    raise ModelValidationError(400, "Unsupported model format.")


def compute_stl_volume_cm3(data: bytes) -> float:
    if len(data) < 84:
        return 0.0
    tri_count = struct.unpack("<I", data[80:84])[0]
    if 84 + tri_count * 50 != len(data):
        return 0.0
    vol_mm3 = 0.0
    offset = 84
    for _ in range(tri_count):
        x0, y0, z0, x1, y1, z1, x2, y2, z2 = struct.unpack_from("<9f", data, offset + 12)
        cx = y1 * z2 - z1 * y2
        cy = z1 * x2 - x1 * z2
        cz = x1 * y2 - y1 * x2
        vol_mm3 += (x0 * cx + y0 * cy + z0 * cz) / 6.0
        offset += 50
    return abs(vol_mm3) / 1000.0


def parse_gcode(path: Path, density: float = 1.24) -> Tuple[int, float, float, int]:
    text = path.read_text(errors="ignore")
    tm = re.search(r";TIME:(\d+)", text)
    mat = re.search(r";Filament used:\s*([\d.]+)m", text, re.I)
    weight = re.search(r";Filament used:\s*([\d.]+)g", text, re.I)
    layer_count_match = re.search(r";LAYER_COUNT:(\d+)", text)

    layers = int(layer_count_match.group(1)) if layer_count_match else 0
    if not layers:
        layers = len(re.findall(r"^;LAYER:\d+", text, re.M))

    seconds = int(tm.group(1)) if tm else 0
    grams = float(weight.group(1)) if weight else 0.0
    if not grams and mat:
        meters = float(mat.group(1))
        grams = meters * density * math.pi * (1.75 ** 2) / 4.0

    total_e = 0.0
    support_e = 0.0
    current_type = ""
    prev_e = 0.0
    absolute_e = True
    for line in text.splitlines():
        if line.startswith(";TYPE:"):
            current_type = line[6:].strip().upper()
            continue
        if line.startswith("M82"):
            absolute_e = True
            continue
        if line.startswith("M83"):
            absolute_e = False
            continue
        if line.startswith("G92") and "E" in line:
            m_e = re.search(r"E(-?[\d.]+)", line)
            if m_e:
                prev_e = float(m_e.group(1))
            continue
        if line.startswith(("G0 ", "G1 ")) and "E" in line:
            m_e = re.search(r"E(-?[\d.]+)", line)
            if m_e:
                e_val = float(m_e.group(1))
                delta = e_val - prev_e if absolute_e else e_val
                if absolute_e:
                    prev_e = e_val
                if delta > 0:
                    total_e += delta
                    if "SUPPORT" in current_type:
                        support_e += delta

    support_grams = 0.0
    if total_e > 0 and grams > 0 and support_e > 0:
        support_grams = grams * (support_e / total_e)

    return seconds, grams, support_grams, layers


def calculate_authoritative_quote(
    *,
    weight_g: float,
    print_time_sec: int,
    material: str,
    currency: str,
    tier: str,
    quantity: int,
    delivery_enabled: bool,
    tax_rate_pct: float,
    failure_risk_pct: float,
    admin_overrides: Optional[dict] = None,
) -> dict:
    curr_key = currency if currency in CURRENCIES else "IRR"
    tier_key = tier if tier in SHOP_TIERS else "standard"
    mat_key = material if material in MATERIAL_DENSITIES else "PLA"

    c_conf = CURRENCIES[curr_key]
    t_conf = SHOP_TIERS[tier_key]

    filament_per_kg = float(c_conf["filamentPerKg"][mat_key])
    machine_per_hour = float(c_conf["machinePerHour"]) * float(t_conf["machineMultiplier"])
    labor = float(c_conf["labor"]) * float(t_conf["laborMultiplier"])
    delivery_fee = float(c_conf["delivery"])
    min_order_fee = float(c_conf["minOrderFee"])
    markup = float(t_conf["defaultMarkup"])

    if admin_overrides:
        if admin_overrides.get("filamentPerKg") is not None:
            filament_per_kg = max(0.0, float(admin_overrides["filamentPerKg"]))
        if admin_overrides.get("machinePerHour") is not None:
            machine_per_hour = max(0.0, float(admin_overrides["machinePerHour"]))
        if admin_overrides.get("labor") is not None:
            labor = max(0.0, float(admin_overrides["labor"]))
        if admin_overrides.get("delivery") is not None:
            delivery_fee = max(0.0, float(admin_overrides["delivery"]))
        if admin_overrides.get("markup") is not None:
            markup = max(0.0, min(300.0, float(admin_overrides["markup"])))

    qty = max(1, min(250, int(quantity)))
    risk_pct = max(0.0, min(50.0, float(failure_risk_pct)))
    vat_pct = max(0.0, min(40.0, float(tax_rate_pct)))

    unit_material_cost = (weight_g / 1000.0) * filament_per_kg
    unit_machine_cost = (print_time_sec / 3600.0) * machine_per_hour
    raw_material_cost = unit_material_cost * qty
    raw_machine_cost = unit_machine_cost * qty

    batch_discount_pct = 15.0 if qty >= 25 else 10.0 if qty >= 10 else 5.0 if qty >= 5 else 0.0
    batch_discount = (raw_material_cost + raw_machine_cost) * (batch_discount_pct / 100.0)
    risk_allowance = (raw_material_cost + raw_machine_cost - batch_discount) * (risk_pct / 100.0)

    base_cost = raw_material_cost + raw_machine_cost - batch_discount + risk_allowance + labor
    markup_amount = base_cost * (markup / 100.0)
    pre_delivery = base_cost + markup_amount
    min_order_applied = pre_delivery < min_order_fee
    if min_order_applied:
        pre_delivery = min_order_fee

    delivery_cost = delivery_fee if delivery_enabled else 0.0
    pre_tax_total = pre_delivery + delivery_cost
    tax_amount = pre_tax_total * (vat_pct / 100.0)
    total = pre_tax_total + tax_amount

    return {
        "currency": curr_key,
        "tier": tier_key,
        "quantity": qty,
        "material_cost": raw_material_cost,
        "machine_cost": raw_machine_cost,
        "batch_discount_pct": batch_discount_pct,
        "batch_discount": batch_discount,
        "failure_risk_pct": risk_pct,
        "risk_allowance": risk_allowance,
        "labor_cost": labor,
        "delivery_cost": delivery_cost,
        "markup_pct": markup,
        "markup_amount": markup_amount,
        "min_order_fee": min_order_fee,
        "min_order_applied": min_order_applied,
        "tax_rate_pct": vat_pct,
        "tax_amount": tax_amount,
        "total": total,
        "unit_price": total / qty,
    }
