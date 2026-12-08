import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import * as THREE from "three";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import CheckoutModal from "./components/CheckoutModal";
import OrderPortalSection from "./components/OrderPortalSection";
import QuoteBreakdown, {
  AutoOrientSuggestion,
  SavedQuoteItem,
} from "./components/QuoteBreakdown";
import QuoteSheetModal from "./components/QuoteSheetModal";
import SampleCatalogSection from "./components/SampleCatalogSection";
import type { PrintSimulatorHandle } from "./components/PrintSimulator3D";
import {
  advanceOrderStatusRecord,
  fetchOrderById,
  loadOrdersFromStorage,
  OrderItem,
  OrderRecord,
  OrderStatus,
  payOrderRecord,
  saveOrdersToStorage,
} from "./utils/orderPortal";
import {
  computeFileSha256,
  publishShareableQuote,
  resolveSharedQuoteFromUrl,
  SharedQuoteDocument,
} from "./utils/quoteShare";
import {
  CURRENCIES,
  CURRENCY_LIST,
  CurrencyCode,
  FDM_MATERIALS,
  FILAMENT_COLORS,
  formatDuration,
  formatMoney,
  MATERIALS,
  MaterialId,
  PRINTER_PROFILES,
  PrinterId,
  PrinterMode,
  routePrinter,
  SAMPLE_OBJECTS,
  SampleObjectMeta,
  SHOP_TIERS,
  ShopTierId,
  SLA_MATERIALS,
} from "./data/catalog";
import {
  computeQuoteFromMetrics,
  CostConfig,
  estimatePrintFromGeometry,
  extractGeometryAnalysis,
  GeometryAnalysis,
  OrientationCandidate,
  PrintConfig,
  RotationSteps,
  SimulationEstimate,
} from "./engine/meshAnalyzer";
import {
  buildParametricGeometry,
  DEFAULT_PARAMETRIC,
  geometryToStlFile,
  ParametricKind,
  ParametricParams,
} from "./engine/parametricBuilder";
import type { DfmAnalysis } from "./engine/dfmAnalyzer";
import type { BackendToolpathLayer } from "./engine/toolpathGenerator";
import {
  CURRENCY_NAMES,
  Lang,
  MATERIAL_I18N,
  PARAMETRIC_NAMES,
  PRINTER_I18N,
  SAMPLE_I18N,
  TIER_I18N,
  UI_COPY,
} from "./i18n/translations";

const PrintSimulator3D = lazy(() => import("./components/PrintSimulator3D"));

const ENV_API = import.meta.env.VITE_API_URL || "";

const LS_LANG_KEY = "3dprice.lang.v1";
const LS_PREFS_KEY = "3dprice.prefs.v2";
const LS_BASKET_KEY = "3dprice.basket.v1";

type ObjectMode = "sample" | "parametric" | "upload";
type ViewMode = "customer" | "operator";

type BackendOverride = {
  weight_g: number;
  print_time_sec: number;
  layers?: number;
  toolpaths?: BackendToolpathLayer[];
};

type PersistedPrefs = {
  viewMode: ViewMode;
  printerMode: PrinterMode;
  currencyCode: CurrencyCode;
  shopTierId: ShopTierId;
  material: MaterialId;
  layerHeight: number;
  infill: number;
  walls: number;
  supports: boolean;
  supportAngle: number;
  filamentPerKg: number;
  machinePerHour: number;
  labor: number;
  delivery: number;
  deliveryEnabled: boolean;
  markup: number;
  quantity: number;
  minOrderFee: number;
  failureRiskPct: number;
  taxRatePct: number;
};

function loadInitialLang(): Lang {
  try {
    const raw = localStorage.getItem(LS_LANG_KEY);
    if (raw === "en" || raw === "fa") return raw;
  } catch {
    // ignore storage errors
  }
  return "fa";
}

function loadInitialPrefs(): PersistedPrefs {
  const defaultCurr = CURRENCIES.IRR;
  const fallback: PersistedPrefs = {
    viewMode: "customer",
    printerMode: "auto",
    currencyCode: "IRR",
    shopTierId: "standard",
    material: "PETG",
    layerHeight: 0.2,
    infill: 20,
    walls: 3,
    supports: true,
    supportAngle: 55,
    filamentPerKg: defaultCurr.filamentPerKg.PETG,
    machinePerHour: defaultCurr.machinePerHour,
    labor: defaultCurr.labor,
    delivery: defaultCurr.delivery,
    deliveryEnabled: false,
    markup: SHOP_TIERS.standard.defaultMarkup,
    quantity: 1,
    minOrderFee: defaultCurr.minOrderFee,
    failureRiskPct: 5,
    taxRatePct: 0,
  };
  try {
    const raw = localStorage.getItem(LS_PREFS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedPrefs>;
    const currCode =
      parsed.currencyCode && parsed.currencyCode in CURRENCIES
        ? parsed.currencyCode
        : fallback.currencyCode;
    const mat =
      parsed.material && parsed.material in MATERIALS
        ? parsed.material
        : fallback.material;
    const tier =
      parsed.shopTierId && parsed.shopTierId in SHOP_TIERS
        ? parsed.shopTierId
        : fallback.shopTierId;
    const printerMode: PrinterMode =
      parsed.printerMode === "auto" ||
      (parsed.printerMode && parsed.printerMode in PRINTER_PROFILES)
        ? parsed.printerMode
        : fallback.printerMode;
    return {
      ...fallback,
      ...parsed,
      currencyCode: currCode,
      material: mat,
      shopTierId: tier,
      printerMode,
      viewMode: parsed.viewMode === "customer" ? "customer" : "operator",
    };
  } catch {
    return fallback;
  }
}

function loadInitialBasket(): SavedQuoteItem[] {
  try {
    const raw = localStorage.getItem(LS_BASKET_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const CURRENCY_ORDER: CurrencyCode[] = [
  "IRR",
  "USD",
  "EUR",
  "GBP",
  "AED",
  "CAD",
  "TRY",
  "JPY",
];

export default function App() {
  const [lang, setLang] = useState<Lang>(loadInitialLang);
  const initialPrefs = useMemo(loadInitialPrefs, []);
  const t = UI_COPY[lang];

  // Object source state
  const [objectMode, setObjectMode] = useState<ObjectMode>("sample");
  const [activeSampleId, setActiveSampleId] = useState<string>(SAMPLE_OBJECTS[0].id);
  const [activeFile, setActiveFile] = useState<File | null>(null);
  const [parametric, setParametric] = useState<ParametricParams>(DEFAULT_PARAMETRIC);
  const [sampleAnalyses, setSampleAnalyses] = useState<Record<string, GeometryAnalysis>>({});
  const sampleFilesRef = useRef<Record<string, File>>({});

  // 3D Simulator state
  const [scalePct, setScalePct] = useState<number>(100);
  const [unitMultiplier, setUnitMultiplier] = useState<number>(1);
  const [rotation, setRotation] = useState<RotationSteps>({ x: 0, y: 0, z: 0 });
  const [wireframe, setWireframe] = useState<boolean>(false);
  const [showOverhangs, setShowOverhangs] = useState<boolean>(true);
  const [showDfmHeatmap, setShowDfmHeatmap] = useState<boolean>(false);
  const [showToolpaths, setShowToolpaths] = useState<boolean>(true);
  const [autoRotate, setAutoRotate] = useState<boolean>(false);
  const [filamentColorId, setFilamentColorId] = useState<string>(FILAMENT_COLORS[0].id);
  const [cameraResetNonce, setCameraResetNonce] = useState<number>(0);
  const [dragActive, setDragActive] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Layer print simulation state
  const [clipEnabled, setClipEnabled] = useState<boolean>(false);
  const [simProgress, setSimProgress] = useState<number>(1);
  const [isPlayingSim, setIsPlayingSim] = useState<boolean>(false);

  // Print & View Mode configuration (persisted) + clean first-view progressive snippets
  const [viewMode, setViewMode] = useState<ViewMode>(initialPrefs.viewMode);
  const [showAdvancedPrint, setShowAdvancedPrint] = useState<boolean>(false);
  const [showCostSnippet, setShowCostSnippet] = useState<boolean>(false);
  const [printerMode, setPrinterMode] = useState<PrinterMode>(initialPrefs.printerMode);
  const [material, setMaterial] = useState<MaterialId>(initialPrefs.material);
  const [layerHeight, setLayerHeight] = useState<number>(initialPrefs.layerHeight);
  const [infill, setInfill] = useState<number>(initialPrefs.infill);
  const [walls, setWalls] = useState<number>(initialPrefs.walls);
  const [supports, setSupports] = useState<boolean>(initialPrefs.supports);
  const [supportAngle, setSupportAngle] = useState<number>(initialPrefs.supportAngle);

  // Currency & Cost configuration (persisted)
  const [currencyCode, setCurrencyCode] = useState<CurrencyCode>(initialPrefs.currencyCode);
  const [shopTierId, setShopTierId] = useState<ShopTierId>(initialPrefs.shopTierId);
  const [filamentPerKg, setFilamentPerKg] = useState<number>(initialPrefs.filamentPerKg);
  const [machinePerHour, setMachinePerHour] = useState<number>(initialPrefs.machinePerHour);
  const [labor, setLabor] = useState<number>(initialPrefs.labor);
  const [delivery, setDelivery] = useState<number>(initialPrefs.delivery);
  const [deliveryEnabled, setDeliveryEnabled] = useState<boolean>(initialPrefs.deliveryEnabled);
  const [markup, setMarkup] = useState<number>(initialPrefs.markup);
  const [quantity, setQuantity] = useState<number>(initialPrefs.quantity);
  const [minOrderFee, setMinOrderFee] = useState<number>(initialPrefs.minOrderFee);
  const [failureRiskPct, setFailureRiskPct] = useState<number>(initialPrefs.failureRiskPct);
  const [taxRatePct, setTaxRatePct] = useState<number>(initialPrefs.taxRatePct);

  // Analysis, Auto-Orient, DFM & Commercial Quote state
  const [analysis, setAnalysis] = useState<GeometryAnalysis | null>(null);
  const [dfmAnalysis, setDfmAnalysis] = useState<DfmAnalysis | null>(null);
  const [orientationCandidates, setOrientationCandidates] = useState<OrientationCandidate[]>([]);
  const [backendOverride, setBackendOverride] = useState<BackendOverride | null>(null);
  const [apiEndpoint, setApiEndpoint] = useState<string>(ENV_API);
  const [showApiConfig, setShowApiConfig] = useState<boolean>(false);
  const [slicingBusy, setSlicingBusy] = useState<boolean>(false);
  const [apiStatusNote, setApiStatusNote] = useState<string | null>(null);
  const [savedQuotes, setSavedQuotes] = useState<SavedQuoteItem[]>(loadInitialBasket);
  const [activeModelSha256, setActiveModelSha256] = useState<string | null>(null);
  const [activeQuoteSheet, setActiveQuoteSheet] = useState<SharedQuoteDocument | null>(null);
  const [shareStatus, setShareStatus] = useState<string | null>(null);
  const [orders, setOrders] = useState<OrderRecord[]>(loadOrdersFromStorage);
  const [selectedOrderId, setSelectedOrderId] = useState<string>(
    () => loadOrdersFromStorage()[0]?.id || "ORD-DEMO4812"
  );
  const [showCheckout, setShowCheckout] = useState<boolean>(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const simulatorRef = useRef<PrintSimulatorHandle>(null);

  const currency = CURRENCIES[currencyCode];
  const filamentHex =
    FILAMENT_COLORS.find((c) => c.id === filamentColorId)?.hex ||
    FILAMENT_COLORS[0].hex;

  // Sync HTML lang, dir & title + persist language
  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === "fa" ? "rtl" : "ltr";
    document.title = UI_COPY[lang].pageTitle;
    try {
      localStorage.setItem(LS_LANG_KEY, lang);
    } catch {
      // ignore
    }
  }, [lang]);

  // Persist user preferences & cost configuration
  useEffect(() => {
    const payload: PersistedPrefs = {
      viewMode,
      printerMode,
      currencyCode,
      shopTierId,
      material,
      layerHeight,
      infill,
      walls,
      supports,
      supportAngle,
      filamentPerKg,
      machinePerHour,
      labor,
      delivery,
      deliveryEnabled,
      markup,
      quantity,
      minOrderFee,
      failureRiskPct,
      taxRatePct,
    };
    try {
      localStorage.setItem(LS_PREFS_KEY, JSON.stringify(payload));
    } catch {
      // ignore
    }
  }, [
    viewMode,
    printerMode,
    currencyCode,
    shopTierId,
    material,
    layerHeight,
    infill,
    walls,
    supports,
    supportAngle,
    filamentPerKg,
    machinePerHour,
    labor,
    delivery,
    deliveryEnabled,
    markup,
    quantity,
    minOrderFee,
    failureRiskPct,
    taxRatePct,
  ]);

  // Persist saved quote basket
  useEffect(() => {
    try {
      localStorage.setItem(LS_BASKET_KEY, JSON.stringify(savedQuotes));
    } catch {
      // ignore
    }
  }, [savedQuotes]);

  // Persist customer orders portal state
  useEffect(() => {
    saveOrdersToStorage(orders);
  }, [orders]);

  // Compute SHA-256 fingerprint for active uploaded/sample file & resolve shared URL quote / order
  useEffect(() => {
    if (!activeFile || objectMode === "parametric") {
      setActiveModelSha256(null);
      return;
    }
    let cancelled = false;
    computeFileSha256(activeFile).then((hash) => {
      if (!cancelled) setActiveModelSha256(hash);
    });
    return () => {
      cancelled = true;
    };
  }, [activeFile, objectMode]);

  useEffect(() => {
    let cancelled = false;
    resolveSharedQuoteFromUrl(apiEndpoint).then((doc) => {
      if (!cancelled && doc) {
        setActiveQuoteSheet(doc);
      }
    });
    const params = new URLSearchParams(window.location.search);
    const orderParam = params.get("order");
    if (orderParam) {
      fetchOrderById(orderParam, apiEndpoint).then((found) => {
        if (cancelled) return;
        if (found) {
          setOrders((prev) => [found, ...prev.filter((o) => o.id !== found.id)]);
          setSelectedOrderId(found.id);
        } else {
          setSelectedOrderId(orderParam.toUpperCase());
        }
        setTimeout(() => {
          document.getElementById("orders")?.scrollIntoView({ behavior: "smooth" });
        }, 200);
      });
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Build parametric BufferGeometry when in parametric mode
  const parametricGeometry = useMemo(() => {
    if (objectMode !== "parametric") return null;
    return buildParametricGeometry(parametric);
  }, [objectMode, parametric]);

  // Preload all 6 sample STL files cleanly for instant switching & live matrix
  useEffect(() => {
    let cancelled = false;
    const loader = new STLLoader();

    const loadSample = async (sample: SampleObjectMeta, makeActive: boolean) => {
      try {
        const res = await fetch(sample.url);
        if (!res.ok) return;
        const buf = await res.arrayBuffer();
        if (cancelled) return;

        const file = new File([buf], sample.fileName, { type: "model/stl" });
        sampleFilesRef.current[sample.id] = file;

        if (makeActive) {
          setActiveFile(file);
        }

        const geom = loader.parse(buf);
        geom.computeVertexNormals();
        const mesh = new THREE.Mesh(geom);
        const analyzed = extractGeometryAnalysis(mesh);
        geom.dispose();

        if (!cancelled) {
          setSampleAnalyses((prev) => ({ ...prev, [sample.id]: analyzed }));
        }
      } catch (err) {
        console.error(`Failed loading sample ${sample.fileName}`, err);
      }
    };

    const first = SAMPLE_OBJECTS[0];
    loadSample(first, true).then(() => {
      SAMPLE_OBJECTS.slice(1).forEach((s) => loadSample(s, false));
    });

    return () => {
      cancelled = true;
    };
  }, []);

  // Clear backend override whenever geometry or print settings change
  useEffect(() => {
    setBackendOverride(null);
    setApiStatusNote(null);
  }, [
    activeFile,
    parametricGeometry,
    scalePct,
    unitMultiplier,
    rotation.x,
    rotation.y,
    rotation.z,
    material,
    layerHeight,
    infill,
    walls,
    supports,
    supportAngle,
  ]);

  const syncRates = useCallback(
    (nextCurrency: CurrencyCode, nextMaterial: MaterialId, nextTier: ShopTierId) => {
      const curr = CURRENCIES[nextCurrency];
      const tier = SHOP_TIERS[nextTier];
      const roundVal = (v: number) =>
        curr.decimals === 0 ? Math.round(v) : Number(v.toFixed(2));
      setFilamentPerKg(roundVal(curr.filamentPerKg[nextMaterial]));
      setMachinePerHour(roundVal(curr.machinePerHour * tier.machineMultiplier));
      setLabor(roundVal(curr.labor * tier.laborMultiplier));
      setDelivery(roundVal(curr.delivery));
      setMinOrderFee(roundVal(curr.minOrderFee));
      setMarkup(tier.defaultMarkup);
    },
    []
  );

  const handleCurrencyChange = (nextCode: CurrencyCode) => {
    setCurrencyCode(nextCode);
    syncRates(nextCode, material, shopTierId);
  };

  const handleMaterialChange = (nextMat: MaterialId) => {
    setMaterial(nextMat);
    setBackendOverride(null);
    const curr = CURRENCIES[currencyCode];
    setFilamentPerKg(
      curr.decimals === 0
        ? Math.round(curr.filamentPerKg[nextMat])
        : Number(curr.filamentPerKg[nextMat].toFixed(2))
    );
    if (SLA_MATERIALS.includes(nextMat)) {
      if (printerMode === "generic_fdm_220" || printerMode === "large_fdm_350") {
        setPrinterMode("sla_resin");
      }
      if (layerHeight > 0.1) setLayerHeight(0.05);
    } else {
      if (printerMode === "sla_resin") {
        setPrinterMode("auto");
      }
      if (layerHeight < 0.08) setLayerHeight(0.2);
    }
  };

  const handlePrinterModeChange = (nextMode: PrinterMode) => {
    setPrinterMode(nextMode);
    setBackendOverride(null);
    const curr = CURRENCIES[currencyCode];
    if (nextMode === "sla_resin") {
      if (!SLA_MATERIALS.includes(material)) {
        const nextMat: MaterialId = "STANDARD_RESIN";
        setMaterial(nextMat);
        setFilamentPerKg(
          curr.decimals === 0
            ? Math.round(curr.filamentPerKg[nextMat])
            : Number(curr.filamentPerKg[nextMat].toFixed(2))
        );
      }
      if (layerHeight > 0.1 || layerHeight < 0.025) setLayerHeight(0.05);
    } else if (nextMode === "generic_fdm_220" || nextMode === "large_fdm_350") {
      if (SLA_MATERIALS.includes(material)) {
        const nextMat: MaterialId = "PETG";
        setMaterial(nextMat);
        setFilamentPerKg(
          curr.decimals === 0
            ? Math.round(curr.filamentPerKg[nextMat])
            : Number(curr.filamentPerKg[nextMat].toFixed(2))
        );
      }
      const profile = PRINTER_PROFILES[nextMode];
      if (layerHeight < profile.layerMinMm || layerHeight > profile.layerMaxMm) {
        setLayerHeight(profile.defaultLayerMm);
      }
    }
  };

  const handleTierChange = (nextTier: ShopTierId) => {
    setShopTierId(nextTier);
    syncRates(currencyCode, material, nextTier);
  };

  const printerRouting = useMemo(
    () =>
      routePrinter(
        analysis?.dims || { x: 0, y: 0, z: 0 },
        printerMode,
        material
      ),
    [analysis, printerMode, material]
  );
  const activePrinterId: PrinterId = printerRouting.printerId;
  const activePrinter = PRINTER_PROFILES[activePrinterId];
  const isSlaPrinter = activePrinter.process === "SLA";

  const printConfig: PrintConfig = useMemo(
    () => ({
      material,
      layerHeight,
      infill,
      walls,
      supports,
      supportAngle,
      printerId: activePrinterId,
    }),
    [material, layerHeight, infill, walls, supports, supportAngle, activePrinterId]
  );

  const costConfig: CostConfig = useMemo(
    () => ({
      filamentPerKg,
      machinePerHour,
      printerMachineMultiplier: activePrinter.machineMultiplier,
      labor,
      delivery,
      deliveryEnabled,
      markup,
      quantity,
      minOrderFee,
      failureRiskPct,
      taxRatePct,
    }),
    [
      filamentPerKg,
      machinePerHour,
      activePrinter.machineMultiplier,
      labor,
      delivery,
      deliveryEnabled,
      markup,
      quantity,
      minOrderFee,
      failureRiskPct,
      taxRatePct,
    ]
  );

  const estimate: SimulationEstimate | null = useMemo(() => {
    if (!analysis || analysis.triangles === 0) return null;
    const sim = estimatePrintFromGeometry(analysis, printConfig, costConfig);
    if (!backendOverride) return sim;

    const weightG = backendOverride.weight_g || sim.weightG;
    const printTimeSec = backendOverride.print_time_sec || sim.printTimeSec;
    const quote = computeQuoteFromMetrics(weightG, printTimeSec, costConfig);
    return {
      ...sim,
      weightG,
      modelWeightG: Math.max(0, weightG - sim.supportWeightG),
      printTimeSec,
      layers: backendOverride.layers || sim.layers,
      quote,
      source: "cura-api",
    };
  }, [analysis, printConfig, costConfig, backendOverride]);

  // Compute Auto-Orient savings suggestion across 7 principal orientations
  const autoOrientSuggestion: AutoOrientSuggestion | null = useMemo(() => {
    if (!estimate || orientationCandidates.length === 0) return null;

    let best: { cand: OrientationCandidate; est: SimulationEstimate } | null = null;
    for (const cand of orientationCandidates) {
      const est = estimatePrintFromGeometry(cand.analysis, printConfig, costConfig);
      if (est.flags.exceedsBed) continue;
      if (
        !best ||
        est.quote.total < best.est.quote.total - 1e-6 ||
        (Math.abs(est.quote.total - best.est.quote.total) <= 1e-6 &&
          est.supportWeightG < best.est.supportWeightG)
      ) {
        best = { cand, est };
      }
    }

    if (!best) return null;
    const sameOrientation =
      best.cand.rotation.x === rotation.x &&
      best.cand.rotation.y === rotation.y &&
      best.cand.rotation.z === rotation.z;
    if (sameOrientation) return null;

    const savings = estimate.quote.total - best.est.quote.total;
    const savingsPct = estimate.quote.total > 0 ? (savings / estimate.quote.total) * 100 : 0;
    const fixesBedFit = estimate.flags.exceedsBed && !best.est.flags.exceedsBed;

    if (!fixesBedFit && savingsPct < 3) return null;

    return {
      rotation: best.cand.rotation,
      newTotal: best.est.quote.total,
      savings: Math.max(0, savings),
      savingsPct: Math.max(0, savingsPct),
      weightSavedG: Math.max(0, estimate.supportWeightG - best.est.supportWeightG),
      fixesBedFit,
    };
  }, [estimate, orientationCandidates, printConfig, costConfig, rotation]);

  // Animate Layer-by-Layer print simulation when playing
  useEffect(() => {
    if (!isPlayingSim) return;
    setClipEnabled(true);
    const id = window.setInterval(() => {
      setSimProgress((prev) => {
        const next = prev + 0.012;
        if (next >= 1) {
          setIsPlayingSim(false);
          return 1;
        }
        return next;
      });
    }, 45);
    return () => window.clearInterval(id);
  }, [isPlayingSim]);

  const clipHeightMm = useMemo(() => {
    const maxY = estimate?.dims.y || 60;
    return Math.max(0.25, simProgress * maxY);
  }, [simProgress, estimate?.dims.y]);

  const activeLayerIndex = useMemo(() => {
    if (!estimate) return 1;
    return Math.max(1, Math.min(estimate.layers, Math.round(simProgress * estimate.layers)));
  }, [simProgress, estimate]);

  const activeModelName = useMemo(() => {
    if (objectMode === "parametric") {
      return `${PARAMETRIC_NAMES[lang][parametric.kind]} (${parametric.width}×${parametric.depth}×${parametric.height})`;
    }
    if (objectMode === "sample") {
      return (
        SAMPLE_I18N[lang][activeSampleId]?.name ||
        activeFile?.name ||
        "Sample Model"
      );
    }
    return activeFile?.name || "Uploaded Model";
  }, [objectMode, parametric, activeSampleId, activeFile, lang]);

  const selectSample = (sample: SampleObjectMeta, scroll = false) => {
    setBackendOverride(null);
    setObjectMode("sample");
    setActiveSampleId(sample.id);
    setScalePct(100);
    setUnitMultiplier(1);
    setRotation({ x: 0, y: 0, z: 0 });
    setClipEnabled(false);
    setIsPlayingSim(false);
    setSimProgress(1);

    const cached = sampleFilesRef.current[sample.id];
    if (cached) {
      setActiveFile(cached);
    } else {
      fetch(sample.url)
        .then((r) => r.arrayBuffer())
        .then((buf) => {
          const f = new File([buf], sample.fileName, { type: "model/stl" });
          sampleFilesRef.current[sample.id] = f;
          setActiveFile(f);
        });
    }
    if (scroll) {
      workspaceRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  };

  const handleFileUpload = (file: File) => {
    if (!/\.(stl|obj|3mf)$/i.test(file.name)) {
      setLoadError(t.invalidFile);
      return;
    }
    setBackendOverride(null);
    setObjectMode("upload");
    setActiveFile(file);
    setScalePct(100);
    setUnitMultiplier(1);
    setRotation({ x: 0, y: 0, z: 0 });
    setClipEnabled(false);
    setIsPlayingSim(false);
    setSimProgress(1);
  };

  const downloadParametricStl = () => {
    if (!parametricGeometry) return;
    const filename = `parametric-${parametric.kind}-${parametric.width}x${parametric.depth}x${parametric.height}.stl`;
    const f = geometryToStlFile(parametricGeometry, filename);
    const url = URL.createObjectURL(f);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const sliceWithBackendApi = async () => {
    const endpoint = apiEndpoint.trim();
    const targetFile =
      objectMode === "parametric" && parametricGeometry
        ? geometryToStlFile(parametricGeometry, `parametric-${parametric.kind}.stl`)
        : activeFile;
    if (!targetFile) return;

    setSlicingBusy(true);
    setApiStatusNote(null);

    const buildForm = () => {
      const form = new FormData();
      form.append("file", targetFile);
      form.append("printer", printerMode);
      form.append("material", material);
      form.append("layerHeight", String(layerHeight));
      form.append("infill", String(infill));
      form.append("walls", String(walls));
      form.append("supports", String(supports));
      form.append("supportAngle", String(supportAngle));
      form.append("currency", currencyCode);
      form.append("tier", shopTierId);
      form.append("quantity", String(quantity));
      form.append("deliveryEnabled", String(deliveryEnabled));
      form.append("taxRatePct", String(taxRatePct));
      form.append("failureRiskPct", String(failureRiskPct));
      form.append("filamentPerKg", String(filamentPerKg));
      form.append("machinePerHour", String(machinePerHour));
      form.append("labor", String(labor));
      form.append("delivery", String(deliveryEnabled ? delivery : 0));
      form.append("markup", String(markup));
      return form;
    };

    try {
      const base = endpoint.replace(/\/+$/, "");
      const enqueueRes = await fetch(`${base}/api/slice/jobs`, {
        method: "POST",
        body: buildForm(),
      });

      if (enqueueRes.status === 404 || enqueueRes.status === 405) {
        const res = await fetch(`${base}/api/slice`, {
          method: "POST",
          body: buildForm(),
        });
        if (!res.ok) throw new Error(await res.text());
        const data = await res.json();
        setBackendOverride({
          weight_g: data.weight_g,
          print_time_sec: data.print_time_sec,
          layers: data.layers,
          toolpaths: Array.isArray(data.toolpaths) ? data.toolpaths : undefined,
        });
        setApiStatusNote(t.apiVerifiedNote);
        return;
      }

      if (!enqueueRes.ok) throw new Error(await enqueueRes.text());
      let job = await enqueueRes.json();

      if (job.status === "completed" && job.result) {
        setBackendOverride({
          weight_g: job.result.weight_g,
          print_time_sec: job.result.print_time_sec,
          layers: job.result.layers,
          toolpaths: Array.isArray(job.result.toolpaths)
            ? job.result.toolpaths
            : undefined,
        });
        setApiStatusNote(t.apiVerifiedNote);
        return;
      }

      setApiStatusNote(t.apiQueuedNote);
      const jobId = String(job.job_id || "");
      for (let attempt = 0; attempt < 60 && jobId; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 450));
        const pollRes = await fetch(
          `${base}/api/slice/jobs/${encodeURIComponent(jobId)}`
        );
        if (!pollRes.ok) throw new Error(await pollRes.text());
        job = await pollRes.json();
        if (job.status === "running" || job.status === "slicing") {
          setApiStatusNote(t.apiSlicingWorkerNote);
        } else if (job.status === "completed" && job.result) {
          setBackendOverride({
            weight_g: job.result.weight_g,
            print_time_sec: job.result.print_time_sec,
            layers: job.result.layers,
            toolpaths: Array.isArray(job.result.toolpaths)
              ? job.result.toolpaths
              : undefined,
          });
          setApiStatusNote(t.apiVerifiedNote);
          return;
        } else if (job.status === "failed") {
          throw new Error(job.error || "Slice job failed");
        }
      }
      throw new Error("Slice job timed out");
    } catch {
      setBackendOverride(null);
      setApiStatusNote(t.apiFallbackNote);
    } finally {
      setSlicingBusy(false);
    }
  };

  const addCurrentToSavedQuotes = () => {
    if (!estimate) return;
    setSavedQuotes((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        modelName: activeModelName,
        material,
        layerHeight,
        infill,
        supports,
        quantity,
        weightG: estimate.weightG,
        printTimeSec: estimate.printTimeSec,
        printerId: activePrinterId,
        dimsMm: estimate.dims,
        currencyCode,
        unitPrice: estimate.quote.unitPrice,
        total: estimate.quote.total,
      },
    ]);
  };

  const buildQuoteDocument = useCallback(
    (includeSnapshot: boolean): SharedQuoteDocument | null => {
      if (!estimate) return null;
      const randomHex = Array.from(crypto.getRandomValues(new Uint8Array(4)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase();
      return {
        id: `Q-${randomHex}`,
        createdAt: new Date().toISOString(),
        lang,
        currency: currencyCode,
        shopTierId,
        printerId: activePrinterId,
        modelName: activeModelName,
        modelSha256: activeModelSha256,
        dimsMm: estimate.dims,
        volumeCm3: estimate.volumeCm3,
        weightG: estimate.weightG,
        modelWeightG: estimate.modelWeightG,
        supportWeightG: estimate.supportWeightG,
        layers: estimate.layers,
        printTimeSec: estimate.printTimeSec,
        material,
        layerHeight,
        infill,
        walls,
        supports,
        supportAngle,
        quantity,
        materialCost: estimate.quote.materialCost,
        machineCost: estimate.quote.machineCost,
        batchDiscountPct: estimate.quote.batchDiscountPct,
        batchDiscount: estimate.quote.batchDiscount,
        riskAllowance: estimate.quote.riskAllowance,
        laborCost: estimate.quote.laborCost,
        deliveryCost: estimate.quote.deliveryCost,
        markupPct: markup,
        markupAmount: estimate.quote.markupAmount,
        minOrderApplied: estimate.quote.minOrderApplied,
        minOrderFee: estimate.quote.minOrderFee,
        taxRatePct: estimate.quote.taxRatePct,
        taxAmount: estimate.quote.taxAmount,
        unitPrice: estimate.quote.unitPrice,
        total: estimate.quote.total,
        basket: savedQuotes,
        snapshotDataUrl: includeSnapshot
          ? simulatorRef.current?.captureSnapshot() || null
          : null,
        source: estimate.source,
      };
    },
    [
      estimate,
      lang,
      currencyCode,
      shopTierId,
      activeModelName,
      activeModelSha256,
      material,
      layerHeight,
      infill,
      walls,
      supports,
      supportAngle,
      quantity,
      markup,
      savedQuotes,
    ]
  );

  const openPdfQuoteSheet = () => {
    const doc = buildQuoteDocument(true);
    if (doc) setActiveQuoteSheet(doc);
  };

  const handleShareCurrentQuote = async () => {
    const doc = buildQuoteDocument(false);
    if (!doc) return;
    setShareStatus("...");
    try {
      const res = await publishShareableQuote(doc, apiEndpoint);
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(res.shareUrl);
      }
      setShareStatus(res.persistedOnEdge ? `${res.id} ✓` : t.copied);
    } catch {
      setShareStatus(t.copied);
    }
    setTimeout(() => setShareStatus(null), 2200);
  };

  const handleScaleToFit = () => {
    if (!estimate) return;
    const bed = activePrinter.buildVolumeMm;
    const ratio = Math.min(
      bed.x / Math.max(0.01, estimate.dims.x),
      bed.y / Math.max(0.01, estimate.dims.z),
      bed.z / Math.max(0.01, estimate.dims.y)
    );
    const nextPct = Math.max(5, Math.floor(scalePct * ratio * 0.94));
    setScalePct(nextPct);
  };

  const checkoutItems: OrderItem[] = useMemo(() => {
    const matchingSaved = savedQuotes.filter((q) => q.currencyCode === currencyCode);
    if (matchingSaved.length > 0) {
      return matchingSaved.map((q) => ({
        modelName: q.modelName,
        material: q.material,
        layerHeight: q.layerHeight,
        infill: q.infill,
        supports: q.supports,
        quantity: q.quantity,
        weightG: q.weightG,
        printTimeSec: q.printTimeSec,
        unitPrice: q.unitPrice,
        total: q.total,
      }));
    }
    if (!estimate) return [];
    return [
      {
        modelName: activeModelName,
        material,
        layerHeight,
        infill: isSlaPrinter ? 100 : infill,
        supports,
        quantity,
        weightG: estimate.weightG,
        printTimeSec: estimate.printTimeSec,
        unitPrice: estimate.quote.unitPrice,
        total: estimate.quote.total,
      },
    ];
  }, [
    savedQuotes,
    currencyCode,
    estimate,
    activeModelName,
    material,
    layerHeight,
    isSlaPrinter,
    infill,
    supports,
    quantity,
  ]);

  const checkoutTotal = useMemo(
    () => checkoutItems.reduce((acc, item) => acc + item.total, 0),
    [checkoutItems]
  );

  const handleOrderCreated = (order: OrderRecord) => {
    setOrders((prev) => [order, ...prev.filter((o) => o.id !== order.id)]);
    setSelectedOrderId(order.id);
    setTimeout(() => {
      document.getElementById("orders")?.scrollIntoView({ behavior: "smooth" });
    }, 120);
  };

  const handlePayPortalOrder = async (order: OrderRecord) => {
    const updated = await payOrderRecord(order, apiEndpoint);
    setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
    setSelectedOrderId(updated.id);
  };

  const handleAdvancePortalStatus = async (
    order: OrderRecord,
    nextStatus: OrderStatus
  ) => {
    const updated = await advanceOrderStatusRecord(order, nextStatus, apiEndpoint);
    setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
    setSelectedOrderId(updated.id);
  };

  const rotateAxis = (axis: keyof RotationSteps) => {
    setRotation((prev) => ({ ...prev, [axis]: (prev[axis] + 1) % 4 }));
  };

  const togglePlaySimulation = () => {
    if (isPlayingSim) {
      setIsPlayingSim(false);
      return;
    }
    if (simProgress >= 0.99 || !clipEnabled) {
      setSimProgress(0.02);
    }
    setClipEnabled(true);
    setIsPlayingSim(true);
  };

  const scrollToWorkspace = () =>
    workspaceRef.current?.scrollIntoView({ behavior: "smooth" });

  const orderedCurrencies = useMemo(
    () =>
      CURRENCY_ORDER.map((c) => CURRENCIES[c]).filter(Boolean) as typeof CURRENCY_LIST,
    []
  );

  const activeQualityPreset = useMemo(() => {
    if (isSlaPrinter) {
      if (Math.abs(layerHeight - 0.1) < 0.008) return "draft";
      if (Math.abs(layerHeight - 0.05) < 0.008) return "standard";
      if (Math.abs(layerHeight - 0.025) < 0.008) return "fine";
      return "custom";
    }
    if (Math.abs(layerHeight - 0.28) < 0.01 && infill === 15) return "draft";
    if (Math.abs(layerHeight - 0.2) < 0.01 && infill === 20) return "standard";
    if (Math.abs(layerHeight - 0.12) < 0.01 && infill === 30) return "fine";
    return "custom";
  }, [layerHeight, infill, isSlaPrinter]);

  return (
    <div className="site" id="top" dir={lang === "fa" ? "rtl" : "ltr"}>
      <header className="nav">
        <a className="brand" href="#top">
          <span>PC</span>
          <b>PrintCost</b>
          <em>3DPRICE</em>
        </a>
        <nav>
          <a href="#workspace">{t.navSimulator}</a>
          <a href="#catalog">{t.navCatalog}</a>
          <a href="#orders">{t.navOrders}</a>
          <a href="#process">{t.navProcess}</a>
          <a
            href="https://github.com/aliaslany/3DPRICE"
            target="_blank"
            rel="noreferrer"
          >
            GitHub ↗
          </a>
        </nav>
        <div className="nav-right">
          <div className="lang-switch" role="group" aria-label="Language">
            <button
              type="button"
              className={lang === "fa" ? "active" : ""}
              onClick={() => setLang("fa")}
            >
              FA
            </button>
            <button
              type="button"
              className={lang === "en" ? "active" : ""}
              onClick={() => setLang("en")}
            >
              EN
            </button>
          </div>
          <button type="button" className="nav-cta" onClick={scrollToWorkspace}>
            {t.navCta} <span>↗</span>
          </button>
        </div>
      </header>

      <section className="hero">
        <div className="hero-copy">
          <div className="eyebrow">
            <i /> {t.heroEyebrow}
          </div>
          <h1>
            {t.heroTitleTop}
            <br />
            <em>{t.heroTitleAccent}</em>
          </h1>
          <p>{t.heroDesc}</p>
          <div className="hero-actions">
            <button type="button" className="primary" onClick={scrollToWorkspace}>
              {t.heroPrimary} <span>{lang === "fa" ? "←" : "→"}</span>
            </button>
            <a href="#catalog">{t.heroSecondary} ↓</a>
          </div>
          <div className="formats">
            <span dir="ltr">STL · OBJ · 3MF</span>
            <span>{t.tabParametric}</span>
            <span>8 {t.currencyLabel}</span>
            <b /> {t.heroFormatNote}
          </div>
        </div>

        <div className="hero-art">
          <div className="orbit o1" />
          <div className="orbit o2" />
          <div className="hero-sim-card">
            <div className="hero-sim-head">
              <small>{t.snapshotLabel}</small>
              <span>
                {estimate?.source === "cura-api" ? t.engineCura : t.engineBrowser}
              </span>
            </div>
            <div className="hero-sim-model">
              <strong>{activeModelName}</strong>
              <span dir="ltr">
                {estimate
                  ? `${estimate.dims.x.toFixed(1)} × ${estimate.dims.y.toFixed(1)} × ${estimate.dims.z.toFixed(1)} mm · ${estimate.volumeCm3.toFixed(1)} cm³`
                  : t.loadingGeom}
              </span>
            </div>
            <div className="hero-sim-metrics">
              <div>
                <small>{t.materialLabel}</small>
                <b dir="ltr">
                  {material} · {estimate ? `${estimate.weightG.toFixed(1)} g` : "—"}
                </b>
              </div>
              <div>
                <small>{t.timeLayersLabel}</small>
                <b>
                  {estimate
                    ? `${formatDuration(estimate.printTimeSec, lang)} · ${estimate.layers}L`
                    : "—"}
                </b>
              </div>
            </div>
            <div className="hero-sim-price">
              <small>
                {t.instantQuoteLabel} ({currency.code})
              </small>
              <strong dir="ltr">
                {estimate ? formatMoney(estimate.quote.total, currency) : "—"}
              </strong>
            </div>
            <div className="hero-curr-pills">
              {(["IRR", "USD", "EUR", "GBP"] as CurrencyCode[]).map((code) => (
                <button
                  type="button"
                  key={code}
                  className={currencyCode === code ? "active" : ""}
                  onClick={() => handleCurrencyChange(code)}
                >
                  {code}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="trustbar">
        <span>{t.trust1}</span>
        <span>{t.trust2}</span>
        <span>{t.trust3}</span>
        <span>{t.trust4}</span>
        <small>{t.trustNote}</small>
      </section>

      <section className="workspace-section" id="workspace" ref={workspaceRef}>
        <div className="section-head">
          <div>
            <div className="eyebrow">{t.wsEyebrow}</div>
            <h2>
              {t.wsTitleTop}
              <br />
              <em>{t.wsTitleAccent}</em>
            </h2>
          </div>
          <div className="workspace-head-controls">
            <div className="currency-strip" role="group" aria-label="View mode">
              <span className="strip-label">{t.viewModeLabel}</span>
              <button
                type="button"
                className={viewMode === "customer" ? "active" : ""}
                onClick={() => setViewMode("customer")}
              >
                {t.modeCustomer}
              </button>
              <button
                type="button"
                className={viewMode === "operator" ? "active" : ""}
                onClick={() => setViewMode("operator")}
              >
                {t.modeOperator}
              </button>
            </div>
            <div className="currency-strip" role="group" aria-label="Sample currencies">
              <span className="strip-label">{t.currencyLabel}</span>
              {orderedCurrencies.map((c) => (
                <button
                  type="button"
                  key={c.code}
                  className={currencyCode === c.code ? "active" : ""}
                  onClick={() => handleCurrencyChange(c.code)}
                  title={CURRENCY_NAMES[lang][c.code]}
                >
                  {c.code} <em>{c.symbol}</em>
                </button>
              ))}
            </div>
            <div className="tier-strip" role="group" aria-label="Shop pricing tiers">
              <span className="strip-label">{t.tierLabel}</span>
              {(Object.keys(SHOP_TIERS) as ShopTierId[]).map((tid) => (
                <button
                  type="button"
                  key={tid}
                  className={shopTierId === tid ? "active" : ""}
                  onClick={() => handleTierChange(tid)}
                  title={TIER_I18N[lang][tid].description}
                >
                  {TIER_I18N[lang][tid].name}{" "}
                  <small>({TIER_I18N[lang][tid].leadTime})</small>
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Source Switcher */}
        <div className="source-bar">
          <div className="mode-tabs">
            <button
              type="button"
              className={objectMode === "sample" ? "active" : ""}
              onClick={() =>
                selectSample(
                  SAMPLE_OBJECTS.find((s) => s.id === activeSampleId) ||
                    SAMPLE_OBJECTS[0]
                )
              }
            >
              {t.tabSamples} ({SAMPLE_OBJECTS.length})
            </button>
            <button
              type="button"
              className={objectMode === "parametric" ? "active" : ""}
              onClick={() => {
                setObjectMode("parametric");
                setScalePct(100);
                setUnitMultiplier(1);
                setRotation({ x: 0, y: 0, z: 0 });
                setClipEnabled(false);
                setIsPlayingSim(false);
                setSimProgress(1);
              }}
            >
              {t.tabParametric}
            </button>
            <button
              type="button"
              className={objectMode === "upload" ? "active" : ""}
              onClick={() => fileInputRef.current?.click()}
            >
              {t.tabUpload}
            </button>
          </div>

          <div className="engine-status-wrap">
            <span
              className={`engine-pill ${estimate?.source === "cura-api" ? "cura" : ""}`}
            >
              <i />
              {estimate?.source === "cura-api" ? t.engineCura : t.engineBrowser}
            </span>
            {viewMode === "operator" && (
              <button
                type="button"
                className="api-toggle-btn"
                onClick={() => setShowApiConfig((v) => !v)}
              >
                {showApiConfig ? t.apiBtnHide : t.apiBtnShow}
              </button>
            )}
          </div>
        </div>

        {showApiConfig && viewMode === "operator" && (
          <div className="api-drawer">
            <div>
              <b>{t.apiTitle}</b>
              <span>{t.apiDesc}</span>
            </div>
            <div className="api-drawer-inputs">
              <input
                type="url"
                dir="ltr"
                placeholder="http://localhost:8000"
                value={apiEndpoint}
                onChange={(e) => setApiEndpoint(e.target.value)}
              />
              <button
                type="button"
                disabled={slicingBusy}
                onClick={sliceWithBackendApi}
              >
                {slicingBusy ? t.apiSlicing : t.apiVerify}
              </button>
            </div>
            {apiStatusNote && <p className="api-note">{apiStatusNote}</p>}
          </div>
        )}

        {objectMode === "sample" && (
          <div className="sample-strip">
            {SAMPLE_OBJECTS.map((s) => {
              const sAnalysis = sampleAnalyses[s.id];
              const sEst = sAnalysis
                ? estimatePrintFromGeometry(sAnalysis, printConfig, costConfig)
                : null;
              const isSelected = activeSampleId === s.id;
              const sMeta = SAMPLE_I18N[lang][s.id];
              return (
                <button
                  type="button"
                  key={s.id}
                  className={`sample-chip ${isSelected ? "active" : ""}`}
                  onClick={() => selectSample(s)}
                >
                  <div className="sample-chip-top">
                    <b>{sMeta?.name || s.name}</b>
                    <span dir="ltr">
                      {sEst ? formatMoney(sEst.quote.total, currency) : "…"}
                    </span>
                  </div>
                  <div className="sample-chip-meta">
                    <small>{sMeta?.category || s.category}</small>
                    <small dir="ltr">
                      {sAnalysis
                        ? `${sAnalysis.dims.x.toFixed(0)}×${sAnalysis.dims.y.toFixed(0)}×${sAnalysis.dims.z.toFixed(0)}`
                        : "…"}
                    </small>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {objectMode === "parametric" && (
          <div className="parametric-bar">
            <div className="param-kinds">
              {(
                ["bracket", "enclosure", "cylinder", "torus"] as ParametricKind[]
              ).map((kind) => (
                <button
                  type="button"
                  key={kind}
                  className={parametric.kind === kind ? "active" : ""}
                  onClick={() => setParametric((p) => ({ ...p, kind }))}
                >
                  {PARAMETRIC_NAMES[lang][kind]}
                </button>
              ))}
            </div>
            <div className="param-sliders">
              <label>
                {t.paramWidth} <output dir="ltr">{parametric.width} mm</output>
                <input
                  type="range"
                  min={20}
                  max={340}
                  value={parametric.width}
                  onChange={(e) =>
                    setParametric((p) => ({ ...p, width: +e.target.value }))
                  }
                />
              </label>
              <label>
                {t.paramDepth} <output dir="ltr">{parametric.depth} mm</output>
                <input
                  type="range"
                  min={20}
                  max={340}
                  value={parametric.depth}
                  onChange={(e) =>
                    setParametric((p) => ({ ...p, depth: +e.target.value }))
                  }
                />
              </label>
              <label>
                {t.paramHeight} <output dir="ltr">{parametric.height} mm</output>
                <input
                  type="range"
                  min={15}
                  max={390}
                  value={parametric.height}
                  onChange={(e) =>
                    setParametric((p) => ({ ...p, height: +e.target.value }))
                  }
                />
              </label>
              <label>
                {t.paramWall} <output dir="ltr">{parametric.wall} mm</output>
                <input
                  type="range"
                  min={2}
                  max={18}
                  value={parametric.wall}
                  onChange={(e) =>
                    setParametric((p) => ({ ...p, wall: +e.target.value }))
                  }
                />
              </label>
              <button
                type="button"
                className="export-stl-btn"
                onClick={downloadParametricStl}
              >
                {t.exportStl}
              </button>
            </div>
          </div>
        )}

        <div className="workspace">
          <div
            className="stage"
            dir="ltr"
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragActive(false);
              const f = e.dataTransfer.files[0];
              if (f) handleFileUpload(f);
            }}
          >
            <Suspense
              fallback={<div className="stage-loading">{t.loadingGeom}</div>}
            >
              <PrintSimulator3D
                ref={simulatorRef}
                file={objectMode === "parametric" ? null : activeFile}
                parametricGeometry={parametricGeometry}
                buildVolumeMm={activePrinter.buildVolumeMm}
                printerId={activePrinterId}
                scalePct={scalePct}
                unitMultiplier={unitMultiplier}
                rotation={rotation}
                materialId={material}
                filamentHex={filamentHex}
                wireframe={wireframe}
                showOverhangs={showOverhangs}
                showDfmHeatmap={showDfmHeatmap}
                showToolpaths={showToolpaths}
                infillPct={infill}
                wallCount={walls}
                backendToolpaths={backendOverride?.toolpaths || null}
                supportAngle={supportAngle}
                supportsEnabled={supports}
                supportPillars={estimate?.supportPillars || []}
                clipEnabled={clipEnabled}
                clipHeightMm={clipHeightMm}
                autoRotate={autoRotate}
                cameraResetNonce={cameraResetNonce}
                onAnalysis={setAnalysis}
                onDfmAnalysis={setDfmAnalysis}
                onOrientationCandidates={setOrientationCandidates}
                onLoadError={(err) => setLoadError(err ? t.parseError : null)}
              />
            </Suspense>

            <input
              ref={fileInputRef}
              hidden
              type="file"
              accept=".stl,.obj,.3mf"
              onChange={(e) =>
                e.target.files?.[0] && handleFileUpload(e.target.files[0])
              }
            />

            {dragActive && <div className="drop">{t.dropPrompt}</div>}

            {loadError && <div className="stage-error">{loadError}</div>}

            {/* Top-left Geometry Telemetry Overlay */}
            <div className="stage-hud-top">
              <div className="hud-badge">
                <b>{activeModelName}</b>
                <span>
                  {estimate
                    ? `${estimate.volumeCm3.toFixed(2)} cm³ · ${estimate.triangles.toLocaleString()} tris`
                    : t.analyzingMesh}
                </span>
              </div>
              {estimate && (
                <div
                  className={`fit-pill ${
                    !estimate.flags.exceedsBed ? "ok" : "warn"
                  }`}
                >
                  {!estimate.flags.exceedsBed
                    ? `${t.fitsBed} ${activePrinter.buildVolumeMm.x}×${activePrinter.buildVolumeMm.y}×${activePrinter.buildVolumeMm.z}`
                    : t.exceedsBed}
                </div>
              )}
              {printerRouting.autoRoutedFrom && (
                <div className="auto-route-pill">{t.autoRoutedNotice}</div>
              )}
            </div>

            {/* Top-right Transform, Units & Filament Swatches */}
            <div className="stage-hud-right">
              <div className="swatch-row">
                {FILAMENT_COLORS.map((fc) => (
                  <button
                    type="button"
                    key={fc.id}
                    className={`swatch ${filamentColorId === fc.id ? "active" : ""}`}
                    style={{ backgroundColor: fc.hex }}
                    onClick={() => setFilamentColorId(fc.id)}
                    aria-label={fc.name}
                    title={fc.name}
                  />
                ))}
              </div>
              <div className="transform-box">
                <label className="scale-inline">
                  <span>
                    {t.scaleLabel} {scalePct}%
                  </span>
                  <input
                    type="range"
                    min={10}
                    max={300}
                    step={5}
                    value={scalePct}
                    onChange={(e) => setScalePct(+e.target.value)}
                  />
                </label>
                <div className="unit-row" title={t.unitLabel}>
                  {(
                    [
                      [1, "mm"],
                      [10, "cm"],
                      [25.4, "in"],
                      [1000, "m"],
                    ] as [number, string][]
                  ).map(([mult, lbl]) => (
                    <button
                      type="button"
                      key={lbl}
                      className={unitMultiplier === mult ? "active" : ""}
                      onClick={() => setUnitMultiplier(mult)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <div className="rotate-row">
                  <button type="button" onClick={() => rotateAxis("x")}>
                    {t.rotateX}
                  </button>
                  <button type="button" onClick={() => rotateAxis("y")}>
                    {t.rotateY}
                  </button>
                  <button type="button" onClick={() => rotateAxis("z")}>
                    {t.rotateZ}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setScalePct(100);
                      setUnitMultiplier(1);
                      setRotation({ x: 0, y: 0, z: 0 });
                    }}
                  >
                    {t.resetTransform}
                  </button>
                </div>
              </div>
            </div>

            {/* Bottom Layer-by-Layer Print Simulator Scrubber */}
            <div className="layer-sim-bar">
              <button
                type="button"
                className={`play-btn ${isPlayingSim ? "playing" : ""}`}
                onClick={togglePlaySimulation}
              >
                {isPlayingSim ? t.pauseSim : t.playSim}
              </button>
              <button
                type="button"
                className={`clip-toggle ${clipEnabled ? "active" : ""}`}
                onClick={() => {
                  setIsPlayingSim(false);
                  setClipEnabled((v) => {
                    if (!v && simProgress >= 0.99) setSimProgress(0.55);
                    return !v;
                  });
                }}
              >
                {clipEnabled ? t.layerCutOn : t.layerCutOff}
              </button>
              <input
                type="range"
                min={0.02}
                max={1}
                step={0.005}
                value={clipEnabled ? simProgress : 1}
                onChange={(e) => {
                  setIsPlayingSim(false);
                  setClipEnabled(true);
                  setSimProgress(+e.target.value);
                }}
                aria-label="Simulated print layer progress"
              />
              <div className="layer-readout">
                {estimate ? (
                  clipEnabled ? (
                    <>
                      <span>
                        L{activeLayerIndex}/{estimate.layers}
                      </span>
                      <span>{clipHeightMm.toFixed(1)}mm</span>
                      <span>{(estimate.weightG * simProgress).toFixed(1)}g</span>
                    </>
                  ) : (
                    <span>
                      {estimate.layers} {t.layersReady}
                    </span>
                  )
                ) : (
                  <span>—</span>
                )}
              </div>
            </div>

            {/* Bottom-left View Toggles */}
            <div className="stage-tools">
              <button type="button" onClick={() => fileInputRef.current?.click()}>
                {t.btnUpload}
              </button>
              <button
                type="button"
                className={wireframe ? "on" : ""}
                onClick={() => setWireframe((v) => !v)}
              >
                {wireframe ? t.btnSolid : t.btnWireframe}
              </button>
              <button
                type="button"
                className={showOverhangs ? "on" : ""}
                onClick={() => setShowOverhangs((v) => !v)}
              >
                {t.btnOverhangs}{" "}
                {estimate && estimate.overhangAreaCm2 > 0.1
                  ? `(${estimate.overhangAreaCm2.toFixed(1)} cm²)`
                  : ""}
              </button>
              <button
                type="button"
                className={showDfmHeatmap ? "on" : ""}
                onClick={() => setShowDfmHeatmap((v) => !v)}
              >
                {t.btnDfmHeatmap}
              </button>
              <button
                type="button"
                className={clipEnabled && showToolpaths ? "on" : ""}
                onClick={() => {
                  if (!clipEnabled) {
                    setClipEnabled(true);
                    if (simProgress >= 0.99) setSimProgress(0.55);
                    setShowToolpaths(true);
                  } else {
                    setShowToolpaths((v) => !v);
                  }
                }}
              >
                {t.btnToolpaths}
              </button>
              <button
                type="button"
                className={autoRotate ? "on" : ""}
                onClick={() => setAutoRotate((v) => !v)}
              >
                {t.btnOrbit}
              </button>
              <button
                type="button"
                onClick={() => setCameraResetNonce((n) => n + 1)}
              >
                {t.btnFit}
              </button>
            </div>

            {estimate && (
              <div className="model-chip">
                <b>
                  {estimate.dims.x.toFixed(1)} × {estimate.dims.y.toFixed(1)} ×{" "}
                  {estimate.dims.z.toFixed(1)} mm
                </b>
                <span>
                  {estimate.supportPillars.length > 0 && supports
                    ? `${estimate.supportPillars.length} ${t.supportStrutsNote} · +${estimate.supportWeightG.toFixed(1)}g`
                    : showOverhangs
                    ? t.overhangHint
                    : t.orbitHint}
                </span>
              </div>
            )}
          </div>

          <aside className="controls">
            <div className="panel-title">
              <b>{t.printSettingsTitle}</b>
              <small dir="ltr">
                {isSlaPrinter
                  ? `${MATERIALS[material].density} g/cm³ · 405nm UV`
                  : `${MATERIALS[material].density} g/cm³ · ${MATERIALS[material].nozzleTemp}°C`}
              </small>
            </div>

            <label>
              {t.printerLabel}
              <select
                value={printerMode}
                onChange={(e) =>
                  handlePrinterModeChange(e.target.value as PrinterMode)
                }
              >
                <option value="auto">{t.printerAutoOption}</option>
                {(Object.keys(PRINTER_PROFILES) as PrinterId[]).map((pid) => (
                  <option key={pid} value={pid}>
                    {PRINTER_I18N[lang][pid].name}
                  </option>
                ))}
              </select>
              <span className="printer-tag">
                {PRINTER_I18N[lang][activePrinterId].spec}
              </span>
            </label>

            <label>
              {t.materialField}
              <select
                value={material}
                onChange={(e) => handleMaterialChange(e.target.value as MaterialId)}
              >
                {(printerMode === "auto"
                  ? (Object.keys(MATERIALS) as MaterialId[])
                  : isSlaPrinter
                  ? SLA_MATERIALS
                  : FDM_MATERIALS
                ).map((m) => (
                  <option key={m} value={m}>
                    {MATERIAL_I18N[lang][m].name}
                  </option>
                ))}
              </select>
            </label>

            {viewMode === "customer" ? (
              <div className="quality-pill-grid">
                <span>{t.qualityPresetField}</span>
                <div>
                  <button
                    type="button"
                    className={activeQualityPreset === "draft" ? "active" : ""}
                    onClick={() => {
                      setLayerHeight(isSlaPrinter ? 0.1 : 0.28);
                      setInfill(isSlaPrinter ? 100 : 15);
                      setWalls(isSlaPrinter ? 3 : 2);
                    }}
                  >
                    {t.tierDraft}
                  </button>
                  <button
                    type="button"
                    className={activeQualityPreset === "standard" ? "active" : ""}
                    onClick={() => {
                      setLayerHeight(isSlaPrinter ? 0.05 : 0.2);
                      setInfill(isSlaPrinter ? 100 : 20);
                      setWalls(3);
                    }}
                  >
                    {t.tierStandard}
                  </button>
                  <button
                    type="button"
                    className={activeQualityPreset === "fine" ? "active" : ""}
                    onClick={() => {
                      setLayerHeight(isSlaPrinter ? 0.025 : 0.12);
                      setInfill(isSlaPrinter ? 100 : 30);
                      setWalls(isSlaPrinter ? 3 : 4);
                    }}
                  >
                    {t.tierFine}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <label>
                  {t.layerHeightField}{" "}
                  <output dir="ltr">
                    {layerHeight.toFixed(isSlaPrinter ? 3 : 2)} mm
                  </output>
                  <input
                    type="range"
                    min={activePrinter.layerMinMm}
                    max={activePrinter.layerMaxMm}
                    step={activePrinter.layerStepMm}
                    value={layerHeight}
                    onChange={(e) => setLayerHeight(+e.target.value)}
                  />
                </label>

                {!isSlaPrinter && (
                  <>
                    <label>
                      {t.infillField} <output dir="ltr">{infill}%</output>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={5}
                        value={infill}
                        onChange={(e) => setInfill(+e.target.value)}
                      />
                    </label>

                    <label>
                      {t.wallsField} <output dir="ltr">{walls}</output>
                      <input
                        type="range"
                        min={1}
                        max={8}
                        value={walls}
                        onChange={(e) => setWalls(+e.target.value)}
                      />
                    </label>
                  </>
                )}
              </>
            )}

            <div className="toggle">
              <span>{t.autoSupportsField}</span>
              <button
                type="button"
                className={supports ? "on" : ""}
                onClick={() => setSupports((v) => !v)}
                aria-label="Toggle automatic supports"
              >
                <i />
              </button>
            </div>

            {viewMode === "customer" && (
              <button
                type="button"
                className="snippet-toggle-btn"
                onClick={() => setShowAdvancedPrint((v) => !v)}
              >
                {t.advancedPrintToggle} {showAdvancedPrint ? "▴" : "▾"}
              </button>
            )}

            {(viewMode === "operator" || showAdvancedPrint) && (
              <div className="snippet-drawer-body">
                {viewMode === "customer" && (
                  <label>
                    {t.layerHeightField}{" "}
                    <output dir="ltr">
                      {layerHeight.toFixed(isSlaPrinter ? 3 : 2)} mm
                    </output>
                    <input
                      type="range"
                      min={activePrinter.layerMinMm}
                      max={activePrinter.layerMaxMm}
                      step={activePrinter.layerStepMm}
                      value={layerHeight}
                      onChange={(e) => setLayerHeight(+e.target.value)}
                    />
                  </label>
                )}
                {viewMode === "customer" && !isSlaPrinter && (
                  <>
                    <label>
                      {t.infillField} <output dir="ltr">{infill}%</output>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={5}
                        value={infill}
                        onChange={(e) => setInfill(+e.target.value)}
                      />
                    </label>
                    <label>
                      {t.wallsField} <output dir="ltr">{walls}</output>
                      <input
                        type="range"
                        min={1}
                        max={8}
                        value={walls}
                        onChange={(e) => setWalls(+e.target.value)}
                      />
                    </label>
                  </>
                )}
                <label>
                  {t.supportAngleField} <output dir="ltr">{supportAngle}°</output>
                  <input
                    type="range"
                    min={35}
                    max={75}
                    step={5}
                    value={supportAngle}
                    onChange={(e) => setSupportAngle(+e.target.value)}
                  />
                </label>
              </div>
            )}

            <div className="rule" />

            <div className="panel-title">
              <b>
                {t.costModelTitle} ({currency.code})
              </b>
              {viewMode === "operator" && (
                <button
                  type="button"
                  className="reset-rates-btn"
                  onClick={() => syncRates(currencyCode, material, shopTierId)}
                >
                  {t.resetDefaults}
                </button>
              )}
            </div>

            {viewMode === "customer" ? (
              <label>
                {t.quantityField}
                <input
                  type="number"
                  dir="ltr"
                  min={1}
                  max={250}
                  value={quantity}
                  onChange={(e) => setQuantity(Math.max(1, +e.target.value || 1))}
                />
              </label>
            ) : (
              <>
                <div className="two-col">
                  <label>
                    {t.quantityField}
                    <input
                      type="number"
                      dir="ltr"
                      min={1}
                      max={250}
                      value={quantity}
                      onChange={(e) => setQuantity(Math.max(1, +e.target.value || 1))}
                    />
                  </label>
                  <label>
                    {t.filamentKgField}
                    <input
                      type="number"
                      dir="ltr"
                      min={0}
                      step={currency.decimals === 0 ? 1000 : 0.5}
                      value={filamentPerKg}
                      onChange={(e) =>
                        setFilamentPerKg(Math.max(0, +e.target.value || 0))
                      }
                    />
                  </label>
                </div>

                <div className="two-col">
                  <label>
                    {t.machineHrField}
                    <input
                      type="number"
                      dir="ltr"
                      min={0}
                      step={currency.decimals === 0 ? 1000 : 0.25}
                      value={machinePerHour}
                      onChange={(e) =>
                        setMachinePerHour(Math.max(0, +e.target.value || 0))
                      }
                    />
                  </label>
                  <label>
                    {t.laborField}
                    <input
                      type="number"
                      dir="ltr"
                      min={0}
                      step={currency.decimals === 0 ? 1000 : 0.5}
                      value={labor}
                      onChange={(e) => setLabor(Math.max(0, +e.target.value || 0))}
                    />
                  </label>
                </div>
              </>
            )}

            <div className="toggle">
              <span>
                {t.includeDelivery} (
                <span dir="ltr">{formatMoney(delivery, currency)}</span>)
              </span>
              <button
                type="button"
                className={deliveryEnabled ? "on" : ""}
                onClick={() => setDeliveryEnabled((v) => !v)}
                aria-label="Toggle delivery cost"
              >
                <i />
              </button>
            </div>

            {deliveryEnabled && viewMode === "operator" && (
              <label>
                {t.deliveryFeeField}
                <input
                  type="number"
                  dir="ltr"
                  min={0}
                  step={currency.decimals === 0 ? 1000 : 0.5}
                  value={delivery}
                  onChange={(e) => setDelivery(Math.max(0, +e.target.value || 0))}
                />
              </label>
            )}

            {viewMode === "customer" && (
              <button
                type="button"
                className="snippet-toggle-btn"
                onClick={() => setShowCostSnippet((v) => !v)}
              >
                {t.costSnippetToggle} {showCostSnippet ? "▴" : "▾"}
              </button>
            )}

            {(viewMode === "operator" || showCostSnippet) && (
              <>
                {viewMode === "operator" && (
                  <>
                    <div className="two-col">
                      <label>
                        {t.minOrderFeeField}
                        <input
                          type="number"
                          dir="ltr"
                          min={0}
                          step={currency.decimals === 0 ? 10000 : 1}
                          value={minOrderFee}
                          onChange={(e) =>
                            setMinOrderFee(Math.max(0, +e.target.value || 0))
                          }
                        />
                      </label>
                      <label>
                        {t.failureRiskField}
                        <input
                          type="number"
                          dir="ltr"
                          min={0}
                          max={50}
                          step={1}
                          value={failureRiskPct}
                          onChange={(e) =>
                            setFailureRiskPct(
                              Math.max(0, Math.min(50, +e.target.value || 0))
                            )
                          }
                        />
                      </label>
                    </div>

                    <label>
                      {t.markupField} <output dir="ltr">{markup}%</output>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={markup}
                        onChange={(e) => setMarkup(+e.target.value)}
                      />
                    </label>
                  </>
                )}

                <label>
                  {t.taxVatField} <output dir="ltr">{taxRatePct}%</output>
                  <input
                    type="range"
                    min={0}
                    max={25}
                    step={1}
                    value={taxRatePct}
                    onChange={(e) => setTaxRatePct(+e.target.value)}
                  />
                </label>
              </>
            )}

            <button
              type="button"
              className="slice"
              onClick={() => setShowCheckout(true)}
              disabled={!estimate}
            >
              {t.checkoutBtn} (
              <span dir="ltr">
                {checkoutItems.length > 0
                  ? formatMoney(checkoutTotal, currency)
                  : "—"}
              </span>
              )
            </button>

            <button
              type="button"
              className="ghost-btn"
              style={{ width: "100%", marginTop: "8px" }}
              onClick={addCurrentToSavedQuotes}
              disabled={!estimate}
            >
              {t.addQuoteBtn} (
              <span dir="ltr">
                {estimate ? formatMoney(estimate.quote.total, currency) : "—"}
              </span>
              )
            </button>
          </aside>
        </div>

        <div className="metrics">
          <div>
            <small>{t.metricTime}</small>
            <strong>
              {estimate ? formatDuration(estimate.printTimeSec, lang) : "—"}
            </strong>
            <span>
              {estimate
                ? quantity > 1
                  ? `×${quantity}: ${formatDuration(estimate.printTimeSec * quantity, lang)}`
                  : t.fromToolpath
                : t.awaitingGeom}
            </span>
          </div>
          <div>
            <small>{t.metricMass}</small>
            <strong dir="ltr">
              {estimate ? `${estimate.weightG.toFixed(1)} g` : "—"}
            </strong>
            <span dir="ltr">
              {estimate
                ? `${estimate.modelWeightG.toFixed(1)}g + ${estimate.supportWeightG.toFixed(1)}g sup · ${estimate.filamentMeters.toFixed(1)}m`
                : "—"}
            </span>
          </div>
          <div>
            <small>{t.metricVolume}</small>
            <strong dir="ltr">
              {estimate ? `${estimate.volumeCm3.toFixed(1)} cm³` : "—"}
            </strong>
            <span>
              {estimate
                ? `${estimate.layers} L @ ${layerHeight.toFixed(isSlaPrinter ? 3 : 2)}mm · ${t.watertightNote}`
                : "—"}
            </span>
          </div>
          <div className="price">
            <small>
              {t.metricQuote} ({currency.code})
            </small>
            <strong dir="ltr">
              {estimate ? formatMoney(estimate.quote.total, currency) : "—"}
            </strong>
            <span>
              {estimate && quantity > 1
                ? `${formatMoney(estimate.quote.unitPrice, currency)} ${t.perUnitSuffix} · ${TIER_I18N[lang][shopTierId].name}`
                : viewMode === "customer"
                ? `${TIER_I18N[lang][shopTierId].name} · ${t.customerLeadNote} ${TIER_I18N[lang][shopTierId].leadTime}`
                : `${TIER_I18N[lang][shopTierId].name} · ${t.inclMargin} ${markup}%`}
            </span>
          </div>
        </div>

        <QuoteBreakdown
          lang={lang}
          viewMode={viewMode}
          modelName={activeModelName}
          analysis={analysis}
          estimate={estimate}
          autoOrient={autoOrientSuggestion}
          printConfig={printConfig}
          costConfig={costConfig}
          currency={currency}
          savedQuotes={savedQuotes}
          dfm={dfmAnalysis}
          showDfmHeatmap={showDfmHeatmap}
          onToggleDfmHeatmap={() => setShowDfmHeatmap((v) => !v)}
          onApplyQualityPreset={(lh, inf, w) => {
            setLayerHeight(lh);
            setInfill(inf);
            setWalls(w);
          }}
          onApplyAutoOrient={(rot) => setRotation(rot)}
          onScaleToFit={handleScaleToFit}
          onApplyUnitMultiplier={(mult) => setUnitMultiplier(mult)}
          onAddSavedQuote={addCurrentToSavedQuotes}
          onOpenPdfQuote={openPdfQuoteSheet}
          onCheckout={() => setShowCheckout(true)}
          onShareLink={handleShareCurrentQuote}
          shareStatus={shareStatus}
          onRemoveSavedQuote={(id) =>
            setSavedQuotes((prev) => prev.filter((item) => item.id !== id))
          }
          onClearSavedQuotes={() => setSavedQuotes([])}
        />
      </section>

      <SampleCatalogSection
        lang={lang}
        sampleAnalyses={sampleAnalyses}
        activeSampleId={objectMode === "sample" ? activeSampleId : null}
        printConfig={printConfig}
        costConfig={costConfig}
        activeCurrency={currency}
        shopTierId={shopTierId}
        onSelectSample={(s) => selectSample(s, true)}
        onSelectCurrency={handleCurrencyChange}
      />

      <OrderPortalSection
        lang={lang}
        viewMode={viewMode}
        orders={orders}
        selectedOrderId={selectedOrderId}
        apiBase={apiEndpoint}
        onSelectOrderId={setSelectedOrderId}
        onPayOrder={handlePayPortalOrder}
        onAdvanceStatus={handleAdvancePortalStatus}
        onOrderFetched={(found) =>
          setOrders((prev) => [found, ...prev.filter((o) => o.id !== found.id)])
        }
      />

      <section className="process" id="process">
        <div className="eyebrow">{t.processEyebrow}</div>
        <h2>
          {t.processTitleTop}
          <br />
          <em>{t.processTitleAccent}</em>
        </h2>
        <div className="cards">
          <article>
            <span>01</span>
            <h3>{t.card1Title}</h3>
            <p>{t.card1Body}</p>
          </article>
          <article>
            <span>02</span>
            <h3>{t.card2Title}</h3>
            <p>{t.card2Body}</p>
          </article>
          <article>
            <span>03</span>
            <h3>{t.card3Title}</h3>
            <p>{t.card3Body}</p>
          </article>
        </div>
      </section>

      <section className="business" id="business">
        <div>
          <div className="eyebrow">{t.archEyebrow}</div>
          <h2>
            {t.archTitleTop}
            <br />
            <em>{t.archTitleAccent}</em>
          </h2>
          <p>{t.archBody}</p>
          <button type="button" className="link-btn" onClick={scrollToWorkspace}>
            {t.archCta}
          </button>
        </div>
        <div className="flow">
          <div>
            <b>{t.flow1Key}</b>
            <span>{t.flow1Val}</span>
          </div>
          <div>
            <b>{t.flow2Key}</b>
            <span>{t.flow2Val}</span>
          </div>
          <div>
            <b>{t.flow3Key}</b>
            <span>{t.flow3Val}</span>
          </div>
          <div>
            <b>{t.flow4Key}</b>
            <span>{t.flow4Val}</span>
          </div>
        </div>
      </section>

      <section className="cta">
        <div className="eyebrow">{t.ctaEyebrow}</div>
        <h2>
          {t.ctaTitleTop}
          <br />
          <em>{t.ctaTitleAccent}</em>
        </h2>
        <button type="button" onClick={scrollToWorkspace}>
          {t.ctaBtn}
        </button>
      </section>

      <footer>
        <div className="brand">
          <span>PC</span>
          <b>PrintCost</b>
        </div>
        <p>{t.footerDesc}</p>
        <div>
          <a href="#workspace">{t.navSimulator}</a>
          <a href="#catalog">{t.navCatalog}</a>
          <a href="#orders">{t.navOrders}</a>
          <a href="#process">{t.navProcess}</a>
          <a
            href="https://github.com/aliaslany/3DPRICE"
            target="_blank"
            rel="noreferrer"
          >
            GitHub
          </a>
        </div>
      </footer>

      {activeQuoteSheet && (
        <QuoteSheetModal
          lang={lang}
          doc={activeQuoteSheet}
          apiBase={apiEndpoint}
          viewMode={viewMode}
          onClose={() => setActiveQuoteSheet(null)}
        />
      )}

      {showCheckout && checkoutItems.length > 0 && (
        <CheckoutModal
          lang={lang}
          currency={currency}
          printerId={activePrinterId}
          items={checkoutItems}
          total={checkoutTotal}
          deliveryEnabled={deliveryEnabled}
          apiBase={apiEndpoint}
          onOrderCreated={handleOrderCreated}
          onClose={() => setShowCheckout(false)}
        />
      )}
    </div>
  );
}
