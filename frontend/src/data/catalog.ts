export type MaterialId = "PLA" | "PETG" | "ABS" | "TPU";

export type CurrencyCode = "USD" | "EUR" | "GBP" | "IRR" | "CAD" | "AED" | "TRY" | "JPY";

export type ShopTierId = "maker" | "standard" | "express";

export type CurrencyPreset = {
  code: CurrencyCode;
  name: string;
  symbol: string;
  symbolPosition: "prefix" | "suffix";
  locale: string;
  decimals: number;
  usdRate: number;
  filamentPerKg: Record<MaterialId, number>;
  machinePerHour: number;
  labor: number;
  delivery: number;
  minOrderFee: number;
};

export const CURRENCIES: Record<CurrencyCode, CurrencyPreset> = {
  USD: {
    code: "USD",
    name: "US Dollar",
    symbol: "$",
    symbolPosition: "prefix",
    locale: "en-US",
    decimals: 2,
    usdRate: 1,
    filamentPerKg: { PLA: 22, PETG: 26, ABS: 27, TPU: 35 },
    machinePerHour: 4.5,
    labor: 5.5,
    delivery: 8.5,
    minOrderFee: 12,
  },
  EUR: {
    code: "EUR",
    name: "Euro",
    symbol: "€",
    symbolPosition: "prefix",
    locale: "en-US",
    decimals: 2,
    usdRate: 0.92,
    filamentPerKg: { PLA: 21, PETG: 24.5, ABS: 25.5, TPU: 33 },
    machinePerHour: 4.2,
    labor: 5.0,
    delivery: 7.9,
    minOrderFee: 11,
  },
  GBP: {
    code: "GBP",
    name: "British Pound",
    symbol: "£",
    symbolPosition: "prefix",
    locale: "en-GB",
    decimals: 2,
    usdRate: 0.79,
    filamentPerKg: { PLA: 18.5, PETG: 21.5, ABS: 22.5, TPU: 29 },
    machinePerHour: 3.6,
    labor: 4.5,
    delivery: 6.5,
    minOrderFee: 9.5,
  },
  IRR: {
    code: "IRR",
    name: "Iranian Toman",
    symbol: "تومان",
    symbolPosition: "suffix",
    locale: "en-US",
    decimals: 0,
    usdRate: 62000,
    // Matches the defaults in backend/app/pricing.py
    filamentPerKg: { PLA: 900000, PETG: 1100000, ABS: 1050000, TPU: 1450000 },
    machinePerHour: 65000,
    labor: 150000,
    delivery: 120000,
    minOrderFee: 250000,
  },
  CAD: {
    code: "CAD",
    name: "Canadian Dollar",
    symbol: "C$",
    symbolPosition: "prefix",
    locale: "en-CA",
    decimals: 2,
    usdRate: 1.38,
    filamentPerKg: { PLA: 30, PETG: 35, ABS: 37, TPU: 48 },
    machinePerHour: 6.2,
    labor: 7.5,
    delivery: 11.5,
    minOrderFee: 16,
  },
  AED: {
    code: "AED",
    name: "UAE Dirham",
    symbol: "AED",
    symbolPosition: "suffix",
    locale: "en-US",
    decimals: 2,
    usdRate: 3.67,
    filamentPerKg: { PLA: 82, PETG: 96, ABS: 100, TPU: 130 },
    machinePerHour: 17,
    labor: 20,
    delivery: 30,
    minOrderFee: 45,
  },
  TRY: {
    code: "TRY",
    name: "Turkish Lira",
    symbol: "₺",
    symbolPosition: "prefix",
    locale: "en-US",
    decimals: 0,
    usdRate: 34.5,
    filamentPerKg: { PLA: 780, PETG: 920, ABS: 960, TPU: 1240 },
    machinePerHour: 155,
    labor: 190,
    delivery: 180,
    minOrderFee: 420,
  },
  JPY: {
    code: "JPY",
    name: "Japanese Yen",
    symbol: "¥",
    symbolPosition: "prefix",
    locale: "en-US",
    decimals: 0,
    usdRate: 154,
    filamentPerKg: { PLA: 3400, PETG: 4000, ABS: 4200, TPU: 5400 },
    machinePerHour: 690,
    labor: 850,
    delivery: 1100,
    minOrderFee: 1800,
  },
};

export const CURRENCY_LIST: CurrencyPreset[] = Object.values(CURRENCIES);

export type MaterialSpec = {
  id: MaterialId;
  name: string;
  density: number; // g/cm3
  speedFactor: number; // relative print speed vs PLA
  nozzleTemp: number;
  bedTemp: number;
  roughness: number;
  metalness: number;
  summary: string;
};

export const MATERIALS: Record<MaterialId, MaterialSpec> = {
  PLA: {
    id: "PLA",
    name: "PLA (Polylactic Acid)",
    density: 1.24,
    speedFactor: 1.0,
    nozzleTemp: 205,
    bedTemp: 60,
    roughness: 0.34,
    metalness: 0.06,
    summary: "Fast, crisp detail, rigid prototypes & display models",
  },
  PETG: {
    id: "PETG",
    name: "PETG (Glycol-Modified PET)",
    density: 1.27,
    speedFactor: 0.85,
    nozzleTemp: 235,
    bedTemp: 80,
    roughness: 0.22,
    metalness: 0.08,
    summary: "Tough, chemical-resistant brackets & functional mounts",
  },
  ABS: {
    id: "ABS",
    name: "ABS (Acrylonitrile Butadiene Styrene)",
    density: 1.04,
    speedFactor: 0.88,
    nozzleTemp: 245,
    bedTemp: 100,
    roughness: 0.44,
    metalness: 0.04,
    summary: "Heat-tolerant lightweight enclosures & mechanical parts",
  },
  TPU: {
    id: "TPU",
    name: "TPU 95A (Flexible Elastomer)",
    density: 1.21,
    speedFactor: 0.62,
    nozzleTemp: 225,
    bedTemp: 55,
    roughness: 0.58,
    metalness: 0.02,
    summary: "Slow print speed, flexible impact-absorbing grips & gaskets",
  },
};

export type ShopTier = {
  id: ShopTierId;
  name: string;
  leadTime: string;
  machineMultiplier: number;
  laborMultiplier: number;
  defaultMarkup: number;
  description: string;
};

export const SHOP_TIERS: Record<ShopTierId, ShopTier> = {
  maker: {
    id: "maker",
    name: "Maker Farm",
    leadTime: "4–6 days",
    machineMultiplier: 0.72,
    laborMultiplier: 0.65,
    defaultMarkup: 15,
    description: "Economy community batch queue pricing",
  },
  standard: {
    id: "standard",
    name: "Standard Studio",
    leadTime: "2–3 days",
    machineMultiplier: 1.0,
    laborMultiplier: 1.0,
    defaultMarkup: 25,
    description: "Balanced commercial FDM service pricing",
  },
  express: {
    id: "express",
    name: "Express Bureau",
    leadTime: "24h priority",
    machineMultiplier: 1.45,
    laborMultiplier: 1.35,
    defaultMarkup: 38,
    description: "Same-day slicing, inspection & priority printer slot",
  },
};

export type FilamentColor = {
  id: string;
  name: string;
  hex: string;
};

export const FILAMENT_COLORS: FilamentColor[] = [
  { id: "violet", name: "Studio Violet", hex: "#aaa0ff" },
  { id: "slate", name: "Carbon Slate", hex: "#6f778c" },
  { id: "amber", name: "Signal Amber", hex: "#e89a4c" },
  { id: "arctic", name: "Arctic Chalk", hex: "#d6d9e4" },
  { id: "mint", name: "Tech Mint", hex: "#68c7a3" },
];

export type SampleObjectMeta = {
  id: string;
  name: string;
  fileName: string;
  url: string;
  category: string;
  recommendedMaterial: MaterialId;
  pricingInsight: string;
};

export const SAMPLE_OBJECTS: SampleObjectMeta[] = [
  {
    id: "mounting-bracket",
    name: "Cantilever L-Bracket",
    fileName: "mounting-bracket.stl",
    url: "./samples/mounting-bracket.stl",
    category: "Mechanical · Overhang",
    recommendedMaterial: "PETG",
    pricingInsight: "48mm overhang flange shows automatic support pillar mass & rotate-to-save pricing",
  },
  {
    id: "helical-gear",
    name: "20-Tooth Spur Gear",
    fileName: "helical-gear.stl",
    url: "./samples/helical-gear.stl",
    category: "Transmission · High Wall",
    recommendedMaterial: "ABS",
    pricingInsight: "Wall line count and infill % drive strength vs. filament cost",
  },
  {
    id: "phone-stand",
    name: "Ergonomic Phone Stand",
    fileName: "phone-stand.stl",
    url: "./samples/phone-stand.stl",
    category: "Consumer · 49° Slope",
    recommendedMaterial: "PLA",
    pricingInsight: "Angled backrest demonstrates support-angle sensitivity around 45°–55°",
  },
  {
    id: "twisted-planter",
    name: "Twisted Ribbed Planter",
    fileName: "twisted-planter.stl",
    url: "./samples/twisted-planter.stl",
    category: "Architectural · Tall",
    recommendedMaterial: "PLA",
    pricingInsight: "128mm Z-height highlights how layer height (0.12 vs 0.28mm) multiplies machine time",
  },
  {
    id: "sensor-enclosure",
    name: "Sensor Housing Tray",
    fileName: "sensor-enclosure.stl",
    url: "./samples/sensor-enclosure.stl",
    category: "Electronics · Batch",
    recommendedMaterial: "ABS",
    pricingInsight: "Large footprint part ideal for simulating batch quantity amortization (×1 to ×25)",
  },
  {
    id: "calibration-cube",
    name: "20mm Calibration Cube",
    fileName: "calibration-cube.stl",
    url: "./samples/calibration-cube.stl",
    category: "Benchmark · Micro",
    recommendedMaterial: "PLA",
    pricingInsight: "Tiny 7.5 cm³ part shows how setup labor dominates small-order unit economics",
  },
];

export const BUILD_VOLUME_MM = { x: 220, y: 220, z: 250 }; // matches backend/profiles/generic_fdm_220.json

export function formatMoney(amount: number, currency: CurrencyPreset): string {
  const formatted = new Intl.NumberFormat(currency.locale, {
    minimumFractionDigits: currency.decimals,
    maximumFractionDigits: currency.decimals,
  }).format(amount);

  return currency.symbolPosition === "prefix"
    ? `${currency.symbol}${formatted}`
    : `${formatted} ${currency.symbol}`;
}

export function formatDuration(seconds: number, lang: "fa" | "en" = "en"): string {
  if (!seconds || seconds <= 0) return "—";
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (lang === "fa") {
    if (hrs === 0) return `${Math.max(1, mins)} دقیقه`;
    return `${hrs} ساعت ${mins} دقیقه`;
  }
  if (hrs === 0) return `${Math.max(1, mins)}m`;
  return `${hrs}h ${mins}m`;
}
