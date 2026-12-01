import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import PrintSimulator3D, { RotationSteps } from "./components/PrintSimulator3D";
import QuoteBreakdown, { SavedQuoteItem } from "./components/QuoteBreakdown";
import SampleCatalogSection from "./components/SampleCatalogSection";
import {
  BUILD_VOLUME_MM,
  CURRENCIES,
  CURRENCY_LIST,
  CurrencyCode,
  FILAMENT_COLORS,
  formatDuration,
  formatMoney,
  MATERIALS,
  MaterialId,
  SAMPLE_OBJECTS,
  SampleObjectMeta,
  SHOP_TIERS,
  ShopTierId,
} from "./data/catalog";
import {
  computeQuoteFromMetrics,
  CostConfig,
  estimatePrintFromGeometry,
  extractGeometryAnalysis,
  GeometryAnalysis,
  PrintConfig,
  SimulationEstimate,
} from "./engine/meshAnalyzer";
import {
  buildParametricGeometry,
  DEFAULT_PARAMETRIC,
  geometryToStlFile,
  ParametricKind,
  ParametricParams,
} from "./engine/parametricBuilder";

const ENV_API = import.meta.env.VITE_API_URL || "";

type ObjectMode = "sample" | "parametric" | "upload";

type BackendOverride = {
  weight_g: number;
  print_time_sec: number;
  layers?: number;
};

export default function App() {
  // Object source state
  const [objectMode, setObjectMode] = useState<ObjectMode>("sample");
  const [activeSampleId, setActiveSampleId] = useState<string>(SAMPLE_OBJECTS[0].id);
  const [activeFile, setActiveFile] = useState<File | null>(null);
  const [parametric, setParametric] = useState<ParametricParams>(DEFAULT_PARAMETRIC);
  const [sampleAnalyses, setSampleAnalyses] = useState<Record<string, GeometryAnalysis>>({});
  const sampleFilesRef = useRef<Record<string, File>>({});

  // 3D Simulator state
  const [scalePct, setScalePct] = useState<number>(100);
  const [rotation, setRotation] = useState<RotationSteps>({ x: 0, y: 0, z: 0 });
  const [wireframe, setWireframe] = useState<boolean>(false);
  const [showOverhangs, setShowOverhangs] = useState<boolean>(true);
  const [autoRotate, setAutoRotate] = useState<boolean>(false);
  const [filamentColorId, setFilamentColorId] = useState<string>(FILAMENT_COLORS[0].id);
  const [cameraResetNonce, setCameraResetNonce] = useState<number>(0);
  const [dragActive, setDragActive] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Layer print simulation state
  const [clipEnabled, setClipEnabled] = useState<boolean>(false);
  const [simProgress, setSimProgress] = useState<number>(1);
  const [isPlayingSim, setIsPlayingSim] = useState<boolean>(false);

  // Print configuration
  const [material, setMaterial] = useState<MaterialId>("PETG");
  const [layerHeight, setLayerHeight] = useState<number>(0.2);
  const [infill, setInfill] = useState<number>(20);
  const [walls, setWalls] = useState<number>(3);
  const [supports, setSupports] = useState<boolean>(true);
  const [supportAngle, setSupportAngle] = useState<number>(55);

  // Currency & Cost configuration
  const [currencyCode, setCurrencyCode] = useState<CurrencyCode>("USD");
  const [shopTierId, setShopTierId] = useState<ShopTierId>("standard");
  const [filamentPerKg, setFilamentPerKg] = useState<number>(
    CURRENCIES.USD.filamentPerKg.PETG
  );
  const [machinePerHour, setMachinePerHour] = useState<number>(
    CURRENCIES.USD.machinePerHour
  );
  const [labor, setLabor] = useState<number>(CURRENCIES.USD.labor);
  const [delivery, setDelivery] = useState<number>(CURRENCIES.USD.delivery);
  const [deliveryEnabled, setDeliveryEnabled] = useState<boolean>(false);
  const [markup, setMarkup] = useState<number>(SHOP_TIERS.standard.defaultMarkup);
  const [quantity, setQuantity] = useState<number>(1);

  // Analysis & Backend slicing state
  const [analysis, setAnalysis] = useState<GeometryAnalysis | null>(null);
  const [backendOverride, setBackendOverride] = useState<BackendOverride | null>(null);
  const [apiEndpoint, setApiEndpoint] = useState<string>(ENV_API);
  const [showApiConfig, setShowApiConfig] = useState<boolean>(false);
  const [slicingBusy, setSlicingBusy] = useState<boolean>(false);
  const [apiStatusNote, setApiStatusNote] = useState<string | null>(null);
  const [savedQuotes, setSavedQuotes] = useState<SavedQuoteItem[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);

  const currency = CURRENCIES[currencyCode];
  const filamentHex =
    FILAMENT_COLORS.find((c) => c.id === filamentColorId)?.hex ||
    FILAMENT_COLORS[0].hex;

  // Build parametric BufferGeometry when in parametric mode
  const parametricGeometry = useMemo(() => {
    if (objectMode !== "parametric") return null;
    return buildParametricGeometry(parametric);
  }, [objectMode, parametric]);

  // Preload all 6 sample STL files cleanly for instant switching & live comparison matrix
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

    // Prioritize initial sample first for immediate render
    const first = SAMPLE_OBJECTS[0];
    loadSample(first, true).then(() => {
      SAMPLE_OBJECTS.slice(1).forEach((s) => loadSample(s, false));
    });

    return () => {
      cancelled = true;
    };
  }, []);

  // Clear backend override whenever model geometry or print settings change
  useEffect(() => {
    setBackendOverride(null);
    setApiStatusNote(null);
  }, [
    activeFile,
    parametricGeometry,
    scalePct,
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

  // Apply currency / tier / material market rates cleanly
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
    const curr = CURRENCIES[currencyCode];
    setFilamentPerKg(
      curr.decimals === 0
        ? Math.round(curr.filamentPerKg[nextMat])
        : Number(curr.filamentPerKg[nextMat].toFixed(2))
    );
  };

  const handleTierChange = (nextTier: ShopTierId) => {
    setShopTierId(nextTier);
    syncRates(currencyCode, material, nextTier);
  };

  const printConfig: PrintConfig = useMemo(
    () => ({
      material,
      layerHeight,
      infill,
      walls,
      supports,
      supportAngle,
    }),
    [material, layerHeight, infill, walls, supports, supportAngle]
  );

  const costConfig: CostConfig = useMemo(
    () => ({
      filamentPerKg,
      machinePerHour,
      labor,
      delivery,
      deliveryEnabled,
      markup,
      quantity,
    }),
    [filamentPerKg, machinePerHour, labor, delivery, deliveryEnabled, markup, quantity]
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
      return `parametric-${parametric.kind}-${parametric.width}x${parametric.depth}x${parametric.height}.stl`;
    }
    if (objectMode === "sample") {
      return (
        SAMPLE_OBJECTS.find((s) => s.id === activeSampleId)?.name ||
        activeFile?.name ||
        "Sample Model"
      );
    }
    return activeFile?.name || "Uploaded Model";
  }, [objectMode, parametric, activeSampleId, activeFile]);

  const selectSample = (sample: SampleObjectMeta, scroll = false) => {
    setObjectMode("sample");
    setActiveSampleId(sample.id);
    setScalePct(100);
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
      setLoadError("Please choose a valid .stl, .obj, or .3mf 3D model.");
      return;
    }
    setObjectMode("upload");
    setActiveFile(file);
    setScalePct(100);
    setRotation({ x: 0, y: 0, z: 0 });
    setClipEnabled(false);
    setIsPlayingSim(false);
    setSimProgress(1);
  };

  const downloadParametricStl = () => {
    if (!parametricGeometry) return;
    const f = geometryToStlFile(parametricGeometry, activeModelName);
    const url = URL.createObjectURL(f);
    const a = document.createElement("a");
    a.href = url;
    a.download = activeModelName;
    a.click();
    URL.revokeObjectURL(url);
  };

  const sliceWithBackendApi = async () => {
    const endpoint = apiEndpoint.trim();
    const targetFile =
      objectMode === "parametric" && parametricGeometry
        ? geometryToStlFile(parametricGeometry, activeModelName)
        : activeFile;
    if (!targetFile) return;

    setSlicingBusy(true);
    setApiStatusNote(null);

    const form = new FormData();
    form.append("file", targetFile);
    form.append("material", material);
    form.append("layerHeight", String(layerHeight));
    form.append("infill", String(infill));
    form.append("walls", String(walls));
    form.append("supports", String(supports));
    form.append("supportAngle", String(supportAngle));
    form.append("filamentPerKg", String(filamentPerKg));
    form.append("machinePerHour", String(machinePerHour));
    form.append("labor", String(labor));
    form.append("delivery", String(deliveryEnabled ? delivery : 0));
    form.append("markup", String(markup));

    try {
      const base = endpoint.replace(/\/+$/, "");
      const res = await fetch(`${base}/api/slice`, { method: "POST", body: form });
      if (!res.ok) throw new Error(await res.text());
      const data = await res.json();
      setBackendOverride({
        weight_g: data.weight_g,
        print_time_sec: data.print_time_sec,
        layers: data.layers,
      });
      setApiStatusNote("Verified using live FastAPI + CuraEngine G-code response.");
    } catch {
      setBackendOverride(null);
      setApiStatusNote(
        "CuraEngine API unavailable — showing accurate Browser Geometry Simulation."
      );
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
        currencyCode,
        unitPrice: estimate.quote.unitPrice,
        total: estimate.quote.total,
      },
    ]);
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

  return (
    <div className="site" id="top">
      <header className="nav">
        <a className="brand" href="#top">
          <span>PC</span>
          <b>PrintCost</b>
          <em>3DPRICE</em>
        </a>
        <nav>
          <a href="#workspace">3D Simulator</a>
          <a href="#catalog">Sample Matrix</a>
          <a href="#process">Pricing Model</a>
          <a
            href="https://github.com/aliaslany/3DPRICE"
            target="_blank"
            rel="noreferrer"
          >
            GitHub ↗
          </a>
        </nav>
        <button type="button" className="nav-cta" onClick={scrollToWorkspace}>
          Open Simulator <span>↗</span>
        </button>
      </header>

      <section className="hero">
        <div className="hero-copy">
          <div className="eyebrow">
            <i /> INTERACTIVE 3D OBJECT SIMULATOR &amp; QUOTATION ENGINE
          </div>
          <h1>
            Simulate every print.
            <br />
            <em>Price with precision.</em>
          </h1>
          <p>
            Inspect real STL, OBJ &amp; 3MF meshes on a calibrated 220×220×250 mm build
            plate, simulate overhangs, support pillars &amp; layer slicing, and compute
            transparent multi-currency manufacturing quotes in real time.
          </p>
          <div className="hero-actions">
            <button type="button" className="primary" onClick={scrollToWorkspace}>
              Launch 3D Simulator <span>→</span>
            </button>
            <a href="#catalog">Compare sample objects &amp; currencies ↓</a>
          </div>
          <div className="formats">
            <span>STL · OBJ · 3MF</span>
            <span>PARAMETRIC CAD</span>
            <span>8 CURRENCIES</span>
            <b /> Zero-backend browser slicing + CuraEngine API ready
          </div>
        </div>

        <div className="hero-art">
          <div className="orbit o1" />
          <div className="orbit o2" />
          <div className="hero-sim-card">
            <div className="hero-sim-head">
              <small>LIVE SIMULATOR SNAPSHOT</small>
              <span>{estimate?.source === "cura-api" ? "CURA G-CODE" : "BROWSER MESH"}</span>
            </div>
            <div className="hero-sim-model">
              <strong>{activeModelName}</strong>
              <span>
                {estimate
                  ? `${estimate.dims.x.toFixed(1)} × ${estimate.dims.y.toFixed(1)} × ${estimate.dims.z.toFixed(1)} mm · ${estimate.volumeCm3.toFixed(1)} cm³`
                  : "Loading 3D geometry…"}
              </span>
            </div>
            <div className="hero-sim-metrics">
              <div>
                <small>MATERIAL</small>
                <b>
                  {material} · {estimate ? `${estimate.weightG.toFixed(1)} g` : "—"}
                </b>
              </div>
              <div>
                <small>TIME / LAYERS</small>
                <b>
                  {estimate
                    ? `${formatDuration(estimate.printTimeSec)} · ${estimate.layers}L`
                    : "—"}
                </b>
              </div>
            </div>
            <div className="hero-sim-price">
              <small>INSTANT QUOTE ({currency.code})</small>
              <strong>
                {estimate ? formatMoney(estimate.quote.total, currency) : "—"}
              </strong>
            </div>
            <div className="hero-curr-pills">
              {(["USD", "EUR", "GBP", "IRR"] as CurrencyCode[]).map((code) => (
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
        <span>01 / LOAD OR BUILD 3D</span>
        <span>02 / SIMULATE OVERHANGS</span>
        <span>03 / SLICE LAYERS</span>
        <span>04 / MULTI-CURRENCY QUOTE</span>
        <small>Built on generic_fdm_220 profile · 0.4 mm nozzle · 1.75 mm filament</small>
      </section>

      <section className="workspace-section" id="workspace" ref={workspaceRef}>
        <div className="section-head">
          <div>
            <div className="eyebrow">01 / 3D OBJECT SIMULATOR &amp; WORKSPACE</div>
            <h2>
              Your 3D object.
              <br />
              <em>Live print physics.</em>
            </h2>
          </div>
          <div className="workspace-head-controls">
            <div className="currency-strip" role="group" aria-label="Sample currencies">
              <span className="strip-label">CURRENCY</span>
              {CURRENCY_LIST.map((c) => (
                <button
                  type="button"
                  key={c.code}
                  className={currencyCode === c.code ? "active" : ""}
                  onClick={() => handleCurrencyChange(c.code)}
                  title={c.name}
                >
                  {c.code} <em>{c.symbol}</em>
                </button>
              ))}
            </div>
            <div className="tier-strip" role="group" aria-label="Shop pricing tiers">
              <span className="strip-label">SHOP TIER</span>
              {(Object.keys(SHOP_TIERS) as ShopTierId[]).map((tid) => (
                <button
                  type="button"
                  key={tid}
                  className={shopTierId === tid ? "active" : ""}
                  onClick={() => handleTierChange(tid)}
                  title={SHOP_TIERS[tid].description}
                >
                  {SHOP_TIERS[tid].name} <small>({SHOP_TIERS[tid].leadTime})</small>
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Source Switcher: Sample Objects / Parametric Builder / Upload */}
        <div className="source-bar">
          <div className="mode-tabs">
            <button
              type="button"
              className={objectMode === "sample" ? "active" : ""}
              onClick={() => selectSample(SAMPLE_OBJECTS.find((s) => s.id === activeSampleId) || SAMPLE_OBJECTS[0])}
            >
              Sample 3D Objects ({SAMPLE_OBJECTS.length})
            </button>
            <button
              type="button"
              className={objectMode === "parametric" ? "active" : ""}
              onClick={() => {
                setObjectMode("parametric");
                setScalePct(100);
                setRotation({ x: 0, y: 0, z: 0 });
                setClipEnabled(false);
                setIsPlayingSim(false);
                setSimProgress(1);
              }}
            >
              Parametric 3D Builder
            </button>
            <button
              type="button"
              className={objectMode === "upload" ? "active" : ""}
              onClick={() => fileInputRef.current?.click()}
            >
              Upload STL / OBJ / 3MF
            </button>
          </div>

          <div className="engine-status-wrap">
            <span className={`engine-pill ${estimate?.source === "cura-api" ? "cura" : ""}`}>
              <i />
              {estimate?.source === "cura-api"
                ? "CURAENGINE G-CODE"
                : "BROWSER GEOMETRY ENGINE"}
            </span>
            <button
              type="button"
              className="api-toggle-btn"
              onClick={() => setShowApiConfig((v) => !v)}
            >
              {showApiConfig ? "Hide Slicer API" : "CuraEngine API"}
            </button>
          </div>
        </div>

        {showApiConfig && (
          <div className="api-drawer">
            <div>
              <b>Optional FastAPI / CuraEngine Endpoint</b>
              <span>
                GitHub Pages runs 100% client-side using real mesh geometry math. If you are
                running the repo&apos;s FastAPI backend locally or on a server, enter its origin
                to verify quotes with native CuraEngine G-code.
              </span>
            </div>
            <div className="api-drawer-inputs">
              <input
                type="url"
                placeholder="http://localhost:8000 (leave blank for same-origin /api)"
                value={apiEndpoint}
                onChange={(e) => setApiEndpoint(e.target.value)}
              />
              <button
                type="button"
                disabled={slicingBusy}
                onClick={sliceWithBackendApi}
              >
                {slicingBusy ? "Slicing via API…" : "Verify with CuraEngine →"}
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
              return (
                <button
                  type="button"
                  key={s.id}
                  className={`sample-chip ${isSelected ? "active" : ""}`}
                  onClick={() => selectSample(s)}
                >
                  <div className="sample-chip-top">
                    <b>{s.name}</b>
                    <span>{sEst ? formatMoney(sEst.quote.total, currency) : "…"}</span>
                  </div>
                  <div className="sample-chip-meta">
                    <small>{s.category}</small>
                    <small>
                      {sAnalysis
                        ? `${sAnalysis.dims.x.toFixed(0)}×${sAnalysis.dims.y.toFixed(0)}×${sAnalysis.dims.z.toFixed(0)} mm`
                        : "Loading"}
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
                [
                  ["bracket", "Cantilever Bracket"],
                  ["enclosure", "Hollow Enclosure"],
                  ["cylinder", "Flanged Cylinder"],
                  ["torus", "Precision Torus"],
                ] as [ParametricKind, string][]
              ).map(([kind, label]) => (
                <button
                  type="button"
                  key={kind}
                  className={parametric.kind === kind ? "active" : ""}
                  onClick={() => setParametric((p) => ({ ...p, kind }))}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="param-sliders">
              <label>
                Width <output>{parametric.width} mm</output>
                <input
                  type="range"
                  min={20}
                  max={180}
                  value={parametric.width}
                  onChange={(e) =>
                    setParametric((p) => ({ ...p, width: +e.target.value }))
                  }
                />
              </label>
              <label>
                Depth <output>{parametric.depth} mm</output>
                <input
                  type="range"
                  min={20}
                  max={180}
                  value={parametric.depth}
                  onChange={(e) =>
                    setParametric((p) => ({ ...p, depth: +e.target.value }))
                  }
                />
              </label>
              <label>
                Height <output>{parametric.height} mm</output>
                <input
                  type="range"
                  min={15}
                  max={200}
                  value={parametric.height}
                  onChange={(e) =>
                    setParametric((p) => ({ ...p, height: +e.target.value }))
                  }
                />
              </label>
              <label>
                Wall / Thick <output>{parametric.wall} mm</output>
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
                Export .STL ↓
              </button>
            </div>
          </div>
        )}

        <div className="workspace">
          <div
            className="stage"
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
            <PrintSimulator3D
              file={objectMode === "parametric" ? null : activeFile}
              parametricGeometry={parametricGeometry}
              scalePct={scalePct}
              rotation={rotation}
              materialId={material}
              filamentHex={filamentHex}
              wireframe={wireframe}
              showOverhangs={showOverhangs}
              supportAngle={supportAngle}
              supportsEnabled={supports}
              supportPillars={estimate?.supportPillars || []}
              clipEnabled={clipEnabled}
              clipHeightMm={clipHeightMm}
              autoRotate={autoRotate}
              cameraResetNonce={cameraResetNonce}
              onAnalysis={setAnalysis}
              onLoadError={setLoadError}
            />

            <input
              ref={fileInputRef}
              hidden
              type="file"
              accept=".stl,.obj,.3mf"
              onChange={(e) => e.target.files?.[0] && handleFileUpload(e.target.files[0])}
            />

            {dragActive && <div className="drop">DROP STL / OBJ / 3MF TO SIMULATE</div>}

            {loadError && <div className="stage-error">{loadError}</div>}

            {/* Top-left Geometry Telemetry Overlay */}
            <div className="stage-hud-top">
              <div className="hud-badge">
                <b>{activeModelName}</b>
                <span>
                  {estimate
                    ? `${estimate.volumeCm3.toFixed(2)} cm³ · ${estimate.triangles.toLocaleString()} tris`
                    : "Analyzing mesh…"}
                </span>
              </div>
              {estimate && (
                <div
                  className={`fit-pill ${
                    estimate.dims.x <= BUILD_VOLUME_MM.x &&
                    estimate.dims.z <= BUILD_VOLUME_MM.y &&
                    estimate.dims.y <= BUILD_VOLUME_MM.z
                      ? "ok"
                      : "warn"
                  }`}
                >
                  {estimate.dims.x <= BUILD_VOLUME_MM.x &&
                  estimate.dims.z <= BUILD_VOLUME_MM.y &&
                  estimate.dims.y <= BUILD_VOLUME_MM.z
                    ? `FITS ${BUILD_VOLUME_MM.x}×${BUILD_VOLUME_MM.y}×${BUILD_VOLUME_MM.z}`
                    : "EXCEEDS BUILD BED"}
                </div>
              )}
            </div>

            {/* Top-right Transform & Filament Swatches */}
            <div className="stage-hud-right">
              <div className="swatch-row" title="Simulated filament color">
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
                  <span>SCALE {scalePct}%</span>
                  <input
                    type="range"
                    min={25}
                    max={250}
                    step={5}
                    value={scalePct}
                    onChange={(e) => setScalePct(+e.target.value)}
                  />
                </label>
                <div className="rotate-row">
                  <button type="button" onClick={() => rotateAxis("x")} title="Rotate 90° around X">
                    ↻ X
                  </button>
                  <button type="button" onClick={() => rotateAxis("y")} title="Rotate 90° around Y">
                    ↻ Y
                  </button>
                  <button type="button" onClick={() => rotateAxis("z")} title="Rotate 90° around Z">
                    ↻ Z
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setScalePct(100);
                      setRotation({ x: 0, y: 0, z: 0 });
                    }}
                    title="Reset transform"
                  >
                    1:1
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
                title="Animate layer-by-layer 3D print simulation"
              >
                {isPlayingSim ? "❚❚ PAUSE" : "▶ SIMULATE PRINT"}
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
                {clipEnabled ? "LAYER CUT: ON" : "LAYER CUT: OFF"}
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
                    <span>{estimate.layers} layers ready</span>
                  )
                ) : (
                  <span>—</span>
                )}
              </div>
            </div>

            {/* Bottom-left View Toggles */}
            <div className="stage-tools">
              <button type="button" onClick={() => fileInputRef.current?.click()}>
                UPLOAD MODEL
              </button>
              <button
                type="button"
                className={wireframe ? "on" : ""}
                onClick={() => setWireframe((v) => !v)}
              >
                {wireframe ? "SOLID" : "WIREFRAME"}
              </button>
              <button
                type="button"
                className={showOverhangs ? "on" : ""}
                onClick={() => setShowOverhangs((v) => !v)}
              >
                OVERHANGS {estimate && estimate.overhangAreaCm2 > 0.1 ? `(${estimate.overhangAreaCm2.toFixed(1)} cm²)` : ""}
              </button>
              <button
                type="button"
                className={autoRotate ? "on" : ""}
                onClick={() => setAutoRotate((v) => !v)}
              >
                ORBIT
              </button>
              <button
                type="button"
                onClick={() => setCameraResetNonce((n) => n + 1)}
              >
                FIT VIEW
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
                    ? `${estimate.supportPillars.length} support struts · +${estimate.supportWeightG.toFixed(1)}g`
                    : showOverhangs
                    ? "Coral = overhangs > threshold"
                    : "Drag to orbit · Scroll to zoom"}
                </span>
              </div>
            )}
          </div>

          <aside className="controls">
            <div className="panel-title">
              <b>PRINT SETTINGS</b>
              <small>
                {MATERIALS[material].density} g/cm³ · {MATERIALS[material].nozzleTemp}°C
              </small>
            </div>

            <label>
              Material
              <select
                value={material}
                onChange={(e) => handleMaterialChange(e.target.value as MaterialId)}
              >
                {(Object.keys(MATERIALS) as MaterialId[]).map((m) => (
                  <option key={m} value={m}>
                    {MATERIALS[m].name}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Layer height <output>{layerHeight.toFixed(2)} mm</output>
              <input
                type="range"
                min={0.08}
                max={0.28}
                step={0.02}
                value={layerHeight}
                onChange={(e) => setLayerHeight(+e.target.value)}
              />
            </label>

            <label>
              Infill density <output>{infill}%</output>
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
              Wall perimeters <output>{walls}</output>
              <input
                type="range"
                min={1}
                max={8}
                value={walls}
                onChange={(e) => setWalls(+e.target.value)}
              />
            </label>

            <div className="toggle">
              <span>Automatic supports</span>
              <button
                type="button"
                className={supports ? "on" : ""}
                onClick={() => setSupports((v) => !v)}
                aria-label="Toggle automatic supports"
              >
                <i />
              </button>
            </div>

            <label>
              Support overhang angle <output>{supportAngle}°</output>
              <input
                type="range"
                min={35}
                max={75}
                step={5}
                value={supportAngle}
                onChange={(e) => setSupportAngle(+e.target.value)}
              />
            </label>

            <div className="rule" />

            <div className="panel-title">
              <b>COST MODEL ({currency.code})</b>
              <button
                type="button"
                className="reset-rates-btn"
                onClick={() => syncRates(currencyCode, material, shopTierId)}
              >
                Reset defaults
              </button>
            </div>

            <div className="two-col">
              <label>
                Quantity
                <input
                  type="number"
                  min={1}
                  max={250}
                  value={quantity}
                  onChange={(e) => setQuantity(Math.max(1, +e.target.value || 1))}
                />
              </label>
              <label>
                Filament / kg
                <input
                  type="number"
                  min={0}
                  step={currency.decimals === 0 ? 1000 : 0.5}
                  value={filamentPerKg}
                  onChange={(e) => setFilamentPerKg(Math.max(0, +e.target.value || 0))}
                />
              </label>
            </div>

            <div className="two-col">
              <label>
                Machine / hour
                <input
                  type="number"
                  min={0}
                  step={currency.decimals === 0 ? 1000 : 0.25}
                  value={machinePerHour}
                  onChange={(e) => setMachinePerHour(Math.max(0, +e.target.value || 0))}
                />
              </label>
              <label>
                Setup &amp; labor
                <input
                  type="number"
                  min={0}
                  step={currency.decimals === 0 ? 1000 : 0.5}
                  value={labor}
                  onChange={(e) => setLabor(Math.max(0, +e.target.value || 0))}
                />
              </label>
            </div>

            <div className="toggle">
              <span>Include delivery ({formatMoney(delivery, currency)})</span>
              <button
                type="button"
                className={deliveryEnabled ? "on" : ""}
                onClick={() => setDeliveryEnabled((v) => !v)}
                aria-label="Toggle delivery cost"
              >
                <i />
              </button>
            </div>

            {deliveryEnabled && (
              <label>
                Delivery fee
                <input
                  type="number"
                  min={0}
                  step={currency.decimals === 0 ? 1000 : 0.5}
                  value={delivery}
                  onChange={(e) => setDelivery(Math.max(0, +e.target.value || 0))}
                />
              </label>
            )}

            <label>
              Profit markup <output>{markup}%</output>
              <input
                type="range"
                min={0}
                max={100}
                value={markup}
                onChange={(e) => setMarkup(+e.target.value)}
              />
            </label>

            <button
              type="button"
              className="slice"
              onClick={addCurrentToSavedQuotes}
              disabled={!estimate}
            >
              + ADD QUOTE ({estimate ? formatMoney(estimate.quote.total, currency) : "—"})
            </button>
          </aside>
        </div>

        <div className="metrics">
          <div>
            <small>PRINT TIME</small>
            <strong>{estimate ? formatDuration(estimate.printTimeSec) : "—"}</strong>
            <span>
              {estimate
                ? `${quantity > 1 ? `×${quantity} total: ${formatDuration(estimate.printTimeSec * quantity)}` : "from layer toolpath model"}`
                : "awaiting geometry"}
            </span>
          </div>
          <div>
            <small>FILAMENT MASS</small>
            <strong>{estimate ? `${estimate.weightG.toFixed(1)} g` : "—"}</strong>
            <span>
              {estimate
                ? `${estimate.modelWeightG.toFixed(1)}g part + ${estimate.supportWeightG.toFixed(1)}g support · ${estimate.filamentMeters.toFixed(1)}m`
                : "model + support extrusion"}
            </span>
          </div>
          <div>
            <small>VOLUME &amp; LAYERS</small>
            <strong>
              {estimate ? `${estimate.volumeCm3.toFixed(1)} cm³` : "—"}
            </strong>
            <span>
              {estimate
                ? `${estimate.layers} layers @ ${layerHeight.toFixed(2)}mm`
                : "watertight divergence volume"}
            </span>
          </div>
          <div className="price">
            <small>CUSTOMER QUOTE ({currency.code})</small>
            <strong>{estimate ? formatMoney(estimate.quote.total, currency) : "—"}</strong>
            <span>
              {estimate && quantity > 1
                ? `${formatMoney(estimate.quote.unitPrice, currency)} / unit · ${SHOP_TIERS[shopTierId].name}`
                : `${SHOP_TIERS[shopTierId].name} · incl. ${markup}% margin`}
            </span>
          </div>
        </div>

        <QuoteBreakdown
          modelName={activeModelName}
          analysis={analysis}
          estimate={estimate}
          printConfig={printConfig}
          costConfig={costConfig}
          currency={currency}
          savedQuotes={savedQuotes}
          onApplyQualityPreset={(lh, inf, w) => {
            setLayerHeight(lh);
            setInfill(inf);
            setWalls(w);
          }}
          onAddSavedQuote={addCurrentToSavedQuotes}
          onRemoveSavedQuote={(id) =>
            setSavedQuotes((prev) => prev.filter((item) => item.id !== id))
          }
          onClearSavedQuotes={() => setSavedQuotes([])}
        />
      </section>

      <SampleCatalogSection
        sampleAnalyses={sampleAnalyses}
        activeSampleId={objectMode === "sample" ? activeSampleId : null}
        printConfig={printConfig}
        costConfig={costConfig}
        activeCurrency={currency}
        shopTierId={shopTierId}
        onSelectSample={(s) => selectSample(s, true)}
        onSelectCurrency={handleCurrencyChange}
      />

      <section className="process" id="process">
        <div className="eyebrow">03 / ACCURATE PRICING PHYSICS</div>
        <h2>
          Every quote stems from
          <br />
          <em>actual 3D geometry.</em>
        </h2>
        <div className="cards">
          <article>
            <span>01</span>
            <h3>Exact Triangle Volume &amp; Area</h3>
            <p>
              Instead of guessing from bounding boxes, 3DPRICE integrates signed
              tetrahedrons across every STL/OBJ/3MF facet, decomposing outer perimeters,
              top/bottom caps, and interior infill.
            </p>
          </article>
          <article>
            <span>02</span>
            <h3>Spatial Overhang &amp; Support Raycast</h3>
            <p>
              Downward-facing triangles steeper than your support threshold project onto
              a 36×36 spatial column grid to detect air gaps above the bed or lower part
              surfaces—adding realistic support mass and visual struts.
            </p>
          </article>
          <article>
            <span>03</span>
            <h3>Dual Browser + CuraEngine Architecture</h3>
            <p>
              On GitHub Pages, the browser simulator delivers instant quotes with zero
              server latency. Behind Cloudflare Workers or local FastAPI,{" "}
              <code>/api/slice</code> upgrades estimates to authoritative CuraEngine G-code.
            </p>
          </article>
        </div>
      </section>

      <section className="business" id="business">
        <div>
          <div className="eyebrow">04 / ARCHITECTURE &amp; DEPLOYMENT</div>
          <h2>
            Static demo precision.
            <br />
            <em>Production slicer ready.</em>
          </h2>
          <p>
            The pricing formula in the browser matches{" "}
            <code>backend/app/main.py</code> and{" "}
            <code>generic_fdm_220.json</code> (220×220×250 mm bed, 0.4 mm nozzle, 1.75
            mm filament):{" "}
            <code>
              (material + machine + labor + delivery) × (1 + markup / 100)
            </code>
            .
          </p>
          <button type="button" className="link-btn" onClick={scrollToWorkspace}>
            Try another model in simulator →
          </button>
        </div>
        <div className="flow">
          <div>
            <b>GEOMETRY</b>
            <span>STL / OBJ / 3MF or Parametric CAD → Volume &amp; Surface Area</span>
          </div>
          <div>
            <b>SIMULATE</b>
            <span>Scale · Rotate 90° · Overhang Angles · Layer-by-Layer Clip</span>
          </div>
          <div>
            <b>SLICE</b>
            <span>Browser Toolpath Estimator or FastAPI + CuraEngine G-code</span>
          </div>
          <div>
            <b>PRICE</b>
            <span>8 Currencies · Shop Tiers · Batch Quantity · Exportable Quotes</span>
          </div>
        </div>
      </section>

      <section className="cta">
        <div className="eyebrow">READY WHEN YOU ARE</div>
        <h2>
          Drop a 3D model.
          <br />
          <em>Watch the price explain itself.</em>
        </h2>
        <button type="button" onClick={scrollToWorkspace}>
          Open 3D Simulator →
        </button>
      </section>

      <footer>
        <div className="brand">
          <span>PC</span>
          <b>PrintCost</b>
        </div>
        <p>3DPRICE — Open-source 3D printing simulator &amp; quotation engine.</p>
        <div>
          <a href="#workspace">Simulator</a>
          <a href="#catalog">Sample Matrix</a>
          <a href="#process">Pricing Physics</a>
          <a
            href="https://github.com/aliaslany/3DPRICE"
            target="_blank"
            rel="noreferrer"
          >
            GitHub
          </a>
        </div>
      </footer>
    </div>
  );
}
