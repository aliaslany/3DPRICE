# 3DPRICE

> **From 3D model to a real print quote.**

3DPRICE is a modern 3D-printing quotation engine for turning STL, OBJ and 3MF models into practical production estimates using real slicing data.

**Upload → Preview → Configure → Slice → Price → Quote**

## Production deployment

The recommended production architecture is deliberately split into two layers:

```text
                         GitHub
                           │
                    GitHub Actions
                           │
             ┌─────────────┴─────────────┐
             ▼                           ▼
       Cloudflare Worker          GitHub Pages
        + static assets             fallback
             │
       same-origin /api
             │
             ▼
       FastAPI / CuraEngine
             │
             ▼
        G-code analysis
```

### Cloudflare production

The repository contains a Cloudflare Worker that:

- serves the compiled Vite SPA as static assets
- provides SPA fallback routing
- persists shareable quotes (`/api/quotes`) and production orders (`/api/orders`) in **Cloudflare D1** and deduplicates 3D models by SHA-256 in **Cloudflare R2** (`/api/models/dedup`)
- handles payment initiation & verified webhooks (`/api/orders/:id/pay`, `/api/webhooks/stripe`) for **Zarinpal**, **Stripe**, bank transfers, and sandbox confirmation
- proxies `/api/slice`, `/api/slice/jobs`, `/api/printers`, and `/health` to the private/production FastAPI origin
- keeps browser requests same-origin, avoiding frontend CORS complexity
- enables Workers logs & traces via `cloudflare/wrangler.jsonc`

Deployment is automated by `.github/workflows/deploy-cloudflare.yml`.

Configure these **GitHub repository variables/secrets**:

| Name | Type | Purpose |
|---|---|---|
| `BACKEND_ORIGIN` | Variable | Public HTTPS origin of FastAPI/CuraEngine |
| `VITE_API_URL` | Variable | Optional direct API URL; normally leave empty |
| `CLOUDFLARE_ACCOUNT_ID` | Secret | Cloudflare account identifier |
| `CLOUDFLARE_API_TOKEN` | Secret | Scoped Cloudflare deployment token |
| `STRIPE_SECRET_KEY` | Worker Secret | Optional Stripe Checkout Sessions key |
| `STRIPE_WEBHOOK_SECRET` | Worker Secret | Stripe HMAC webhook verification secret |
| `ZARINPAL_MERCHANT_ID` | Worker Secret | Optional Zarinpal v4 merchant ID |
| `ADMIN_TOKEN` | Worker Secret | Bearer token for `PATCH /api/orders/:id/status` |

For the recommended setup, leave `VITE_API_URL` empty. The frontend calls `/api/slice`, and the Worker forwards it to `BACKEND_ORIGIN`.

### GitHub Pages (Interactive Simulator & Demo)

`.github/workflows/deploy-pages.yml` automatically builds and deploys `frontend/dist` to GitHub Pages on every push to `main` (and via `workflow_dispatch`).

> **Repository setting:** In **Settings → Pages → Build and deployment → Source**, select **GitHub Actions** so Pages serves the built Vite application rather than the raw `README.md`.

On static GitHub Pages, the built-in **Browser Geometry & Print Simulator** runs client-side directly on STL, OBJ, 3MF, and parametric CAD meshes—computing exact triangle volume, overhang area, support pillars, layer counts, print duration, and multi-currency quotes with zero backend required. When connected to FastAPI/CuraEngine (`VITE_API_URL` or via the in-app **CuraEngine API** drawer), quotes can be verified against native G-code slicing.

## Application architecture

```text
Browser
  │
  ▼
React + TypeScript + Vite + Three.js
  │
  ├── local  → Vite /api proxy → localhost:8000
  │
  └── production → Cloudflare Worker /api
                              │
                              ▼
                     FastAPI + CuraEngine
                              │
                              ▼
                         G-code analysis
                              │
                              ▼
                      Material + print time
                              │
                              ▼
                       Cost calculation
                              │
                              ▼
                           Quote
```

The browser remains responsible for model visualization and interaction. CuraEngine remains authoritative for sliced print time and material consumption.

## What it is

3DPRICE is intentionally more than a calculator UI. The product is built around one focused workflow: make the model visible, make the print settings understandable, use the slicer for production data, and make the final price explainable.

### Current product

- Interactive Three.js **3D Object Simulator** with dynamic build chambers for **Standard FDM (`220 × 220 × 250 mm`)**, **Large-Format FDM (`350 × 350 × 400 mm`)**, and **Industrial MSLA Resin (`192 × 120 × 240 mm`)** plus **Smart Auto-Routing**
- **6 built-in sample STL objects** (`Cantilever L-Bracket`, `20-Tooth Spur Gear`, `Ergonomic Phone Stand`, `Twisted Ribbed Planter`, `Sensor Housing Tray`, `20mm Calibration Cube`)
- **Parametric 3D Builder** (`Cantilever Bracket`, `Hollow Enclosure`, `Flanged Cylinder`, `Precision Torus`) with live dimension sliders and `.STL` export
- STL / OBJ / 3MF upload, drag & drop, **Auto-Orient**, and CAD **Unit Rescue** (`cm / in / m → mm`)
- **Overhang Analyzer & Simulated Support Pillars** driven by configurable `supportAngle` (`35°–75°`)
- **Layer-by-Layer Print Simulator** with Play/Pause animation and Z-height cutaway slider
- **8 sample currencies** (`USD`, `EUR`, `GBP`, `IRR / Toman`, `CAD`, `AED`, `TRY`, `JPY`), **7 materials** (`PLA`, `PETG`, `ABS`, `TPU`, `STANDARD_RESIN`, `TOUGH_RESIN`, `CLEAR_RESIN`), and **3 shop pricing tiers**
- Queued & POSIX-sandboxed CuraEngine slicing worker pool (`POST /api/slice/jobs`, `GET /api/slice/jobs/{job_id}`) with SHA-256 deduplication and hardened non-root `backend/docker-compose.yml`
- Printable A4 PDF / Share Link quotes, **Checkout & Payment Gateway modal**, and **7-stage Order Status Portal** (`#orders`)

## Local development

### Frontend

```bash
cd frontend
npm install
npm run dev
```

The Vite development server proxies `/api/*` to `http://localhost:8000` automatically.

If you want to call a remote slicer API directly instead, create `frontend/.env.local`:

```env
VITE_API_URL=https://your-slicer-api.example.com
```

### Backend (Queued & Sandboxed Worker Pool)

```bash
cd backend
docker compose up --build
```

Or run directly with Uvicorn (`CuraEngine` in `PATH` or `CURA_ENGINE` configured):

```bash
cd backend
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000
```

## Cloudflare deployment

1. Create a Cloudflare API token with the minimum Workers deployment permissions required for the target account.
2. Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as GitHub Actions secrets.
3. Add `BACKEND_ORIGIN` as a GitHub Actions repository variable, for example `https://api.example.com`.
4. Leave `VITE_API_URL` empty unless you intentionally want direct browser-to-backend calls.
5. Push to `main` or manually run **Deploy 3DPRICE** from GitHub Actions.
6. Attach your custom domain to the `3dprice` Worker in Cloudflare.

The Worker should be treated as the public edge/API gateway. The FastAPI/CuraEngine service should remain on a normal server/container capable of running native slicing workloads.

## Product direction

The commercial experience is deliberately centered on the pricing workflow rather than printer-profile management.

### Next

- [x] Slice / layer visualization
- [x] Quote history & persisted basket
- [x] PDF quotations & shareable links
- [x] Server-authoritative FastAPI pricing & upload validation
- [x] Queued & sandboxed CuraEngine slicing workers
- [x] Multi-printer (`220mm`, `350mm`, `MSLA Resin`) routing
- [x] Orders, payment checkout (Zarinpal / Stripe / sandbox), and live status portal
- [ ] Customer accounts & SSO
- [ ] Operator multi-farm fleet dashboard

## Pricing model

```text
material cost + machine cost
     - batch discount (qty >= 5)
     + failure risk allowance
     + labor
     ↓
base production cost
     ↓
profit markup (floored by minimum order fee)
     + delivery (when enabled)
     + tax / VAT (%)
     ↓
customer price
```

## Project status

**Active development — moving from a functional quotation MVP toward a production-ready 3D-printing quotation and ordering platform.**

## License

License information will be added before the production release.
