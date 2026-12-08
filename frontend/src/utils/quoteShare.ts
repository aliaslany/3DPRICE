import { CurrencyCode, MaterialId, PrinterId, ShopTierId } from "../data/catalog";
import { SavedQuoteItem } from "../components/QuoteBreakdown";

export type SharedQuoteDocument = {
  id: string;
  createdAt: string;
  lang: "fa" | "en";
  currency: CurrencyCode;
  shopTierId: ShopTierId;
  printerId?: PrinterId;
  modelName: string;
  modelSha256?: string | null;
  dimsMm: { x: number; y: number; z: number };
  volumeCm3: number;
  weightG: number;
  modelWeightG: number;
  supportWeightG: number;
  layers: number;
  printTimeSec: number;
  material: MaterialId;
  layerHeight: number;
  infill: number;
  walls: number;
  supports: boolean;
  supportAngle: number;
  quantity: number;
  materialCost: number;
  machineCost: number;
  batchDiscountPct: number;
  batchDiscount: number;
  riskAllowance: number;
  laborCost: number;
  deliveryCost: number;
  markupPct: number;
  markupAmount: number;
  minOrderApplied: boolean;
  minOrderFee: number;
  taxRatePct: number;
  taxAmount: number;
  unitPrice: number;
  total: number;
  basket?: SavedQuoteItem[];
  snapshotDataUrl?: string | null;
  customerName?: string;
  taxId?: string;
  isOfficialInvoice?: boolean;
  projectNotes?: string;
  source?: "browser-simulator" | "cura-api";
};

export async function computeFileSha256(file: File): Promise<string | null> {
  if (!crypto?.subtle) return null;
  try {
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(b64url: string): string {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function buildLocalShareUrl(doc: SharedQuoteDocument): string {
  // Strip base64 PNG snapshot from URL hash so share links remain compact
  const { snapshotDataUrl: _omit, ...compact } = doc;
  const encoded = toBase64Url(JSON.stringify(compact));
  const url = new URL(window.location.href);
  url.searchParams.delete("quote");
  url.hash = `q=${encoded}`;
  return url.toString();
}

export async function publishShareableQuote(
  doc: SharedQuoteDocument,
  apiBase: string
): Promise<{ shareUrl: string; id: string; persistedOnEdge: boolean }> {
  const base = apiBase.trim().replace(/\/+$/, "");
  const isGithubPages = window.location.hostname.endsWith("github.io");

  // Only attempt edge D1 persistence when running behind Worker / configured API
  if (!isGithubPages || base) {
    try {
      const capRes = await fetch(`${base}/api/capabilities`);
      if (capRes.ok) {
        const cap = (await capRes.json()) as { persistence?: boolean };
        if (cap.persistence) {
          const { snapshotDataUrl: _omit, ...payload } = doc;
          const postRes = await fetch(`${base}/api/quotes`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          if (postRes.ok) {
            const created = (await postRes.json()) as { id: string; shareUrl: string };
            return {
              shareUrl: created.shareUrl,
              id: created.id,
              persistedOnEdge: true,
            };
          }
        }
      }
    } catch {
      // Fallback gracefully to self-contained URL hash
    }
  }

  return {
    shareUrl: buildLocalShareUrl(doc),
    id: doc.id,
    persistedOnEdge: false,
  };
}

export async function resolveSharedQuoteFromUrl(
  apiBase: string
): Promise<SharedQuoteDocument | null> {
  try {
    const url = new URL(window.location.href);
    const quoteId = url.searchParams.get("quote");
    if (quoteId && /^Q-[A-F0-9]{8,16}$/i.test(quoteId)) {
      const base = apiBase.trim().replace(/\/+$/, "");
      const res = await fetch(`${base}/api/quotes/${encodeURIComponent(quoteId)}`);
      if (res.ok) {
        return (await res.json()) as SharedQuoteDocument;
      }
    }

    if (url.hash.startsWith("#q=")) {
      const raw = fromBase64Url(url.hash.slice(3));
      const parsed = JSON.parse(raw) as SharedQuoteDocument;
      if (parsed && parsed.modelName && typeof parsed.total === "number") {
        return parsed;
      }
    }
  } catch {
    // Ignore malformed share links
  }
  return null;
}
