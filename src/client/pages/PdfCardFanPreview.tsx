import { useEffect, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, ExternalLink, FileText, Sparkles, X, ZoomIn } from "lucide-react";
import { api } from "../api";

export interface PdfPageThumbItem {
  page: number;
  url: string;
}

export interface PdfPagesManifest {
  available: boolean;
  totalPages: number;
  renderedPages: number;
  cacheKey: string | null;
  pages: PdfPageThumbItem[];
}

const manifestCache = new Map<string, PdfPagesManifest>();
const inflightManifests = new Map<string, Promise<PdfPagesManifest>>();
const preloadedUrls = new Set<string>();

const IMPACT_BEAT_MS = 300;
const SHAKE_DURATION_MS = 160;

function cacheKeyFor(projectId: string, updatedAt: string): string {
  return `${projectId}:${updatedAt}`;
}

function preloadImages(pages: PdfPageThumbItem[], limit = 5): void {
  if (typeof Image === "undefined") return;
  for (const item of pages.slice(0, limit)) {
    if (preloadedUrls.has(item.url)) continue;
    preloadedUrls.add(item.url);
    const img = new Image();
    img.decoding = "async";
    img.src = item.url;
  }
}

export function getCachedPdfPages(projectId: string, updatedAt: string): PdfPagesManifest | null {
  return manifestCache.get(cacheKeyFor(projectId, updatedAt)) ?? null;
}

export async function fetchProjectPdfPages(projectId: string, updatedAt: string): Promise<PdfPagesManifest> {
  const key = cacheKeyFor(projectId, updatedAt);
  const cached = manifestCache.get(key);
  if (cached) return cached;

  let pending = inflightManifests.get(key);
  if (!pending) {
    pending = api<PdfPagesManifest>(`/api/projects/${projectId}/pdf-pages`)
      .then((data) => {
        manifestCache.set(key, data);
        if (data.available) preloadImages(data.pages, 5);
        return data;
      })
      .catch(() => ({
        available: false,
        totalPages: 0,
        renderedPages: 0,
        cacheKey: null,
        pages: []
      }))
      .finally(() => {
        inflightManifests.delete(key);
      });
    inflightManifests.set(key, pending);
  }
  return pending;
}

/** Quietly warm thumbnails for visible dashboard cards so first hover has zero wait. */
export function prefetchProjectPdfPages(projects: ReadonlyArray<{ id: string; updatedAt: string }>): () => void {
  let cancelled = false;
  const queue = projects.slice(0, 12);
  let cursor = 0;

  const runWorker = async () => {
    while (!cancelled && cursor < queue.length) {
      const target = queue[cursor++];
      if (!target) break;
      await fetchProjectPdfPages(target.id, target.updatedAt);
    }
  };

  const timer = window.setTimeout(() => {
    if (cancelled) return;
    void Promise.all([runWorker(), runWorker()]);
  }, 350);

  return () => {
    cancelled = true;
    window.clearTimeout(timer);
  };
}

interface ChaosPose {
  rot: number;
  y: number;
  x: number;
  scale: number;
  originRot: number;
}

const CHAOS_POSES: readonly ChaosPose[] = [
  { rot: -11.0, y: -18, x: -24, scale: 1.06, originRot: -22 },
  { rot:   8.8, y:  19, x: -14, scale: 0.96, originRot: -12 },
  { rot:  -8.0, y: -20, x:  -6, scale: 1.07, originRot: -24 },
  { rot:  10.8, y:  17, x:   4, scale: 1.05, originRot: -15 },
  { rot:  -9.6, y: -15, x:  10, scale: 1.05, originRot: -20 }
];

interface PrismParticle {
  id: number;
  leftPct: number;
  topPct: number;
  dx: number;
  dy: number;
  gravity: number;
  size: number;
  color: string;
  shape: "star" | "diamond" | "dot";
  delayMs: number;
  durMs: number;
  rotDeg: number;
}

// All particles spawn tightly from the center core of the spread, burst radially outward
// (with forward sweep momentum), curve gently downward under slight gravity, and fade away cleanly.
const PRISM_PARTICLES: readonly PrismParticle[] = [
  // Sweeping upper-right arcs (matching card fan momentum)
  { id:  0, leftPct: 32, topPct: 48, dx:  255, dy: -185, gravity: 62, size: 11, color: "#ffffff", shape: "star",    delayMs:  0, durMs: 1580, rotDeg:  115 },
  { id:  1, leftPct: 38, topPct: 47, dx:  330, dy: -165, gravity: 68, size:  9, color: "#f3f8ff", shape: "diamond", delayMs:  8, durMs: 1660, rotDeg: -130 },
  { id:  2, leftPct: 43, topPct: 49, dx:  390, dy: -125, gravity: 64, size: 10, color: "#ffffff", shape: "star",    delayMs: 16, durMs: 1720, rotDeg:   95 },
  { id:  3, leftPct: 28, topPct: 50, dx:  195, dy: -198, gravity: 58, size:  7, color: "#eaf3ff", shape: "dot",     delayMs:  4, durMs: 1460, rotDeg:    0 },
  { id:  4, leftPct: 46, topPct: 46, dx:  295, dy: -145, gravity: 54, size:  6, color: "#ffffff", shape: "dot",     delayMs: 24, durMs: 1380, rotDeg:    0 },
  { id:  5, leftPct: 22, topPct: 49, dx:  155, dy: -172, gravity: 56, size:  9, color: "#f7f5ff", shape: "diamond", delayMs: 12, durMs: 1520, rotDeg:  140 },
  { id:  6, leftPct: 36, topPct: 45, dx:  225, dy: -212, gravity: 66, size:  8, color: "#ffffff", shape: "diamond", delayMs: 20, durMs: 1620, rotDeg:  -95 },

  // Fast center-to-right horizontal & slight-up/down arcs (clear gravity droop)
  { id:  7, leftPct: 34, topPct: 50, dx:  355, dy:  -52, gravity: 64, size: 12, color: "#ffffff", shape: "star",    delayMs:  2, durMs: 1680, rotDeg:  125 },
  { id:  8, leftPct: 42, topPct: 51, dx:  415, dy:  -24, gravity: 72, size:  8, color: "#f0f7ff", shape: "diamond", delayMs: 14, durMs: 1740, rotDeg: -110 },
  { id:  9, leftPct: 47, topPct: 49, dx:  310, dy:  -78, gravity: 58, size:  7, color: "#ffffff", shape: "dot",     delayMs:  6, durMs: 1440, rotDeg:    0 },
  { id: 10, leftPct: 26, topPct: 51, dx:  275, dy:   12, gravity: 60, size:  9, color: "#f5f9ff", shape: "star",    delayMs: 18, durMs: 1540, rotDeg:   85 },
  { id: 11, leftPct: 40, topPct: 52, dx:  380, dy:   38, gravity: 66, size:  6, color: "#eef6ff", shape: "dot",     delayMs: 28, durMs: 1360, rotDeg:    0 },
  { id: 12, leftPct: 18, topPct: 50, dx:  230, dy:  -96, gravity: 55, size:  8, color: "#ffffff", shape: "diamond", delayMs: 10, durMs: 1480, rotDeg: -120 },

  // Sweeping lower-right arcs (accelerated slightly by gravity)
  { id: 13, leftPct: 35, topPct: 53, dx:  265, dy:   82, gravity: 68, size: 11, color: "#ffffff", shape: "star",    delayMs:  5, durMs: 1600, rotDeg: -105 },
  { id: 14, leftPct: 44, topPct: 54, dx:  340, dy:   98, gravity: 74, size:  9, color: "#f6f4ff", shape: "diamond", delayMs: 15, durMs: 1680, rotDeg:  130 },
  { id: 15, leftPct: 30, topPct: 54, dx:  185, dy:  112, gravity: 64, size:  7, color: "#eaf3ff", shape: "dot",     delayMs: 22, durMs: 1420, rotDeg:    0 },
  { id: 16, leftPct: 48, topPct: 52, dx:  235, dy:  124, gravity: 62, size:  8, color: "#ffffff", shape: "diamond", delayMs:  9, durMs: 1500, rotDeg:  -85 },
  { id: 17, leftPct: 38, topPct: 55, dx:  120, dy:  136, gravity: 58, size: 10, color: "#f3f8ff", shape: "star",    delayMs: 30, durMs: 1560, rotDeg:  100 },

  // Vertical-center fountain sparks (shoot straight up/down from center, curve gracefully down)
  { id: 18, leftPct: 39, topPct: 46, dx:   48, dy: -206, gravity: 76, size: 11, color: "#ffffff", shape: "star",    delayMs:  3, durMs: 1660, rotDeg:   90 },
  { id: 19, leftPct: 35, topPct: 47, dx:  -26, dy: -192, gravity: 72, size:  8, color: "#f0f8ff", shape: "diamond", delayMs: 13, durMs: 1560, rotDeg: -115 },
  { id: 20, leftPct: 44, topPct: 47, dx:  105, dy: -202, gravity: 70, size:  6, color: "#ffffff", shape: "dot",     delayMs: 26, durMs: 1380, rotDeg:    0 },
  { id: 21, leftPct: 37, topPct: 54, dx:   24, dy:  128, gravity: 64, size:  7, color: "#f8f5ff", shape: "dot",     delayMs: 11, durMs: 1460, rotDeg:    0 },
  { id: 22, leftPct: 33, topPct: 55, dx:  -48, dy:  118, gravity: 66, size:  9, color: "#ffffff", shape: "diamond", delayMs: 19, durMs: 1540, rotDeg:  125 },

  // Counter-burst up-left, left, and down-left from the center core (full 360 center eruption)
  { id: 23, leftPct: 32, topPct: 48, dx: -145, dy: -174, gravity: 64, size: 10, color: "#ffffff", shape: "star",    delayMs:  4, durMs: 1580, rotDeg: -120 },
  { id: 24, leftPct: 27, topPct: 49, dx: -215, dy: -128, gravity: 60, size:  8, color: "#f2f7ff", shape: "diamond", delayMs: 16, durMs: 1620, rotDeg:  110 },
  { id: 25, leftPct: 24, topPct: 50, dx: -245, dy:  -38, gravity: 58, size:  7, color: "#ffffff", shape: "dot",     delayMs:  7, durMs: 1440, rotDeg:    0 },
  { id: 26, leftPct: 29, topPct: 52, dx: -190, dy:   56, gravity: 62, size:  9, color: "#f7f5ff", shape: "star",    delayMs: 21, durMs: 1540, rotDeg:  -95 },
  { id: 27, leftPct: 34, topPct: 53, dx: -115, dy:  110, gravity: 60, size:  6, color: "#eaf4ff", shape: "dot",     delayMs: 29, durMs: 1360, rotDeg:    0 },
  { id: 28, leftPct: 30, topPct: 46, dx:  -88, dy: -186, gravity: 66, size:  7, color: "#ffffff", shape: "dot",     delayMs: 17, durMs: 1480, rotDeg:    0 },

  // Inner fast micro-stardust burst (short crisp shimmer right around the core, vanishes fastest)
  { id: 29, leftPct: 36, topPct: 50, dx:  135, dy: -112, gravity: 48, size:  5, color: "#ffffff", shape: "dot",     delayMs:  0, durMs: 1180, rotDeg:    0 },
  { id: 30, leftPct: 41, topPct: 50, dx:  165, dy:   64, gravity: 50, size:  5, color: "#f0f7ff", shape: "dot",     delayMs:  8, durMs: 1220, rotDeg:    0 },
  { id: 31, leftPct: 33, topPct: 51, dx: -102, dy:  -88, gravity: 46, size:  6, color: "#ffffff", shape: "diamond", delayMs: 14, durMs: 1240, rotDeg:   80 },
  { id: 32, leftPct: 45, topPct: 48, dx:  205, dy:  -32, gravity: 52, size:  5, color: "#f8f5ff", shape: "dot",     delayMs: 22, durMs: 1260, rotDeg:    0 },
  { id: 33, leftPct: 38, topPct: 52, dx:   82, dy:   88, gravity: 48, size:  6, color: "#ffffff", shape: "star",    delayMs: 12, durMs: 1280, rotDeg:  -90 }
];

function cardTierClass(index: number): string {
  if (index <= 2) return "is-tier-primary";
  if (index === 3) return "is-tier-4";
  return "is-tier-5";
}

function cardBaseDims(index: number): { w: number; h: number } {
  if (index <= 2) return { w: 162, h: 228 };
  if (index === 3) return { w: 124, h: 174 };
  return { w: 96, h: 135 };
}

export interface PdfCardFanPreviewProps {
  projectName: string;
  anchorRect: DOMRect;
  manifest: PdfPagesManifest | null;
  loading: boolean;
  closing: boolean;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onOpenProject: () => void;
}

export function PdfCardFanPreview({
  projectName,
  anchorRect,
  manifest,
  loading,
  closing,
  onMouseEnter,
  onMouseLeave,
  onOpenProject
}: PdfCardFanPreviewProps) {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [interactive, setInteractive] = useState(false);

  const visiblePages = manifest ? manifest.pages.slice(0, 5) : [];
  const impactKey = manifest?.available && manifest.cacheKey ? manifest.cacheKey : null;

  // Keep pointer-events off while cards whip across the source card so they never hijack hover,
  // then unlock full card interaction right as hitstop releases (~460ms).
  useEffect(() => {
    setInteractive(false);
    const timer = window.setTimeout(() => setInteractive(true), 420);
    return () => window.clearTimeout(timer);
  }, [impactKey]);

  // Trigger synchronized micro screen-shake on #root right at the 0.1s hitstop beat (320ms).
  useEffect(() => {
    if (!impactKey || closing) return;
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    const rootEl = document.getElementById("root");
    if (!rootEl) return;

    let clearTimer: number | null = null;
    const startTimer = window.setTimeout(() => {
      document.body.classList.add("pdf-fan-shaking-body");
      rootEl.classList.remove("pdf-fan-screen-shake");
      void rootEl.offsetWidth;
      rootEl.classList.add("pdf-fan-screen-shake");
      clearTimer = window.setTimeout(() => {
        rootEl.classList.remove("pdf-fan-screen-shake");
        document.body.classList.remove("pdf-fan-shaking-body");
      }, SHAKE_DURATION_MS + 30);
    }, IMPACT_BEAT_MS);

    return () => {
      window.clearTimeout(startTimer);
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      rootEl.classList.remove("pdf-fan-screen-shake");
      document.body.classList.remove("pdf-fan-shaking-body");
    };
  }, [impactKey, closing]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (lightboxIndex !== null) {
          event.stopPropagation();
          setLightboxIndex(null);
        } else {
          onMouseLeave();
        }
      } else if (lightboxIndex !== null && visiblePages.length > 0) {
        if (event.key === "ArrowRight") {
          setLightboxIndex((cur) => cur === null ? null : Math.min(visiblePages.length - 1, cur + 1));
        } else if (event.key === "ArrowLeft") {
          setLightboxIndex((cur) => cur === null ? null : Math.max(0, cur - 1));
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onMouseLeave, lightboxIndex, visiblePages.length]);

  if (!loading && (!manifest || !manifest.available || visiblePages.length === 0)) {
    return null;
  }

  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const availRight = viewportW - anchorRect.right - 22;
  const availLeft = anchorRect.left - 22;
  const fanLeft = availRight < 340 && availLeft > availRight;
  const maxAvailWidth = Math.max(300, fanLeft ? availLeft : availRight);

  const pageCount = manifest ? visiblePages.length : 3;
  const remainingPages = manifest ? Math.max(0, manifest.totalPages - visiblePages.length) : 0;

  // Dynamically fit all cards with ZERO overflow clipping / ZERO rectangular mask box!
  let rawCardsW = 0;
  for (let i = 0; i < pageCount; i++) rawCardsW += cardBaseDims(i).w;
  const gap = 13;
  const rawGapsW = Math.max(0, pageCount - 1) * gap;
  const rawMoreW = remainingPages > 0 ? 64 + gap : 0;
  const rawTotalW = rawCardsW + rawGapsW + rawMoreW + 16;
  const fitScale = Math.min(1, maxAvailWidth / rawTotalW);

  const scaledGap = Math.max(8, Math.round(gap * fitScale));
  const trayWidth = Math.round(rawTotalW * fitScale);
  const trayHeight = Math.round(252 * fitScale);

  const rawTop = anchorRect.top + (anchorRect.height - trayHeight) / 2;
  const top = Math.max(16, Math.min(viewportH - trayHeight - 16, rawTop));
  const left = fanLeft
    ? Math.max(14, anchorRect.left - trayWidth - 14)
    : Math.min(viewportW - trayWidth - 14, anchorRect.right + 14);

  const cumulativeOffset = (idx: number): number => {
    let sum = 136;
    for (let k = 0; k < idx; k++) sum += Math.round(cardBaseDims(k).w * fitScale) + scaledGap;
    return sum;
  };

  const skeletonItems = [1, 2, 3];

  return createPortal(
    <>
      <div
        className={`pdf-fan-overlay${!interactive ? " is-launching" : ""}${closing && lightboxIndex === null ? " is-closing" : ""}${fanLeft ? " is-left" : " is-right"}`}
        style={{ top, left, width: trayWidth, height: trayHeight }}
        role="region"
        aria-label={`${projectName} PDF 页面预览`}
        onMouseEnter={onMouseEnter}
        onMouseLeave={() => { if (lightboxIndex === null) onMouseLeave(); }}
      >
        <div className={`pdf-fan-bridge ${fanLeft ? "is-left" : "is-right"}`} aria-hidden="true" />

        <div key={impactKey ?? "loading"} className={`pdf-fan-shake-wrap${impactKey ? " has-impact" : ""}`}>
          {/* Boundless soft radial prism clouds — zero rectangular edges or mask */}
          <div className="pdf-fan-prism-aura" aria-hidden="true" />
          <div className="pdf-fan-prism-caustic" aria-hidden="true" />
          {impactKey && <div className="pdf-fan-impact-shock" aria-hidden="true" />}

          {impactKey && (
            <div className="pdf-fan-particles" aria-hidden="true">
              {PRISM_PARTICLES.map((pt) => {
                const originLeft = fanLeft ? 100 - pt.leftPct : pt.leftPct;
                const pStyle = {
                  left: `${originLeft}%`,
                  top: `${pt.topPct}%`,
                  "--p-dx": `${fanLeft ? -pt.dx : pt.dx}px`,
                  "--p-dy": `${pt.dy}px`,
                  "--p-grav": `${pt.gravity}px`,
                  "--p-size": `${pt.size}px`,
                  "--p-color": pt.color,
                  "--p-delay": `${IMPACT_BEAT_MS + pt.delayMs}ms`,
                  "--p-dur": `${pt.durMs}ms`,
                  "--p-rot": `${fanLeft ? -pt.rotDeg : pt.rotDeg}deg`
                } as CSSProperties;
                return (
                  <span key={pt.id} className="pdf-fan-particle-launch" style={pStyle}>
                    <span className="pdf-fan-particle-gravity">
                      <span className={`pdf-fan-particle-core shape-${pt.shape}`} />
                    </span>
                  </span>
                );
              })}
            </div>
          )}

          <div className="pdf-fan-meta">
            <Sparkles size={12} aria-hidden="true" />
            <span>
              {manifest?.available
                ? `已编译 PDF · 预览前 ${visiblePages.length} 页 / 共 ${manifest.totalPages} 页`
                : "正在展开高清 PDF 页面..."}
            </span>
          </div>

          <div className="pdf-fan-strip" style={{ gap: scaledGap }}>
            {loading && !manifest
              ? skeletonItems.map((num, index) => {
                  const pose = CHAOS_POSES[index % CHAOS_POSES.length];
                  const dist = cumulativeOffset(index);
                  const dims = cardBaseDims(index);
                  const style = {
                    width: Math.round(dims.w * fitScale),
                    height: Math.round(dims.h * fitScale),
                    "--from-x": `${fanLeft ? dist : -dist}px`,
                    "--chaos-x": `${fanLeft ? -pose.x : pose.x}px`,
                    "--chaos-y": `${pose.y}px`,
                    "--chaos-rot": `${fanLeft ? -pose.rot : pose.rot}deg`,
                    "--chaos-scale": String(pose.scale),
                    "--origin-rot": `${fanLeft ? -pose.originRot : pose.originRot}deg`,
                    "--card-z": String(20 - index)
                  } as CSSProperties;
                  return (
                    <div key={`skel-${num}`} className={`pdf-fan-card is-skeleton ${cardTierClass(index)}`} style={style}>
                      <div className={`pdf-fan-card-flight strike-slot-${index}`}>
                        <div className="pdf-fan-card-paper pdf-fan-skeleton-paper">
                          <span className="pdf-fan-skel-line w70" />
                          <span className="pdf-fan-skel-line w45" />
                          <span className="pdf-fan-skel-line w92" />
                          <span className="pdf-fan-skel-line w85" />
                          <span className="pdf-fan-skel-line w78" />
                        </div>
                      </div>
                    </div>
                  );
                })
              : visiblePages.map((item, index) => {
                  const pose = CHAOS_POSES[index % CHAOS_POSES.length];
                  const dist = cumulativeOffset(index);
                  const dims = cardBaseDims(index);
                  const style = {
                    width: Math.round(dims.w * fitScale),
                    height: Math.round(dims.h * fitScale),
                    "--from-x": `${fanLeft ? dist : -dist}px`,
                    "--chaos-x": `${fanLeft ? -pose.x : pose.x}px`,
                    "--chaos-y": `${pose.y}px`,
                    "--chaos-rot": `${fanLeft ? -pose.rot : pose.rot}deg`,
                    "--chaos-scale": String(pose.scale),
                    "--origin-rot": `${fanLeft ? -pose.originRot : pose.originRot}deg`,
                    "--card-z": String(20 - index)
                  } as CSSProperties;
                  return (
                    <div
                      key={`${manifest?.cacheKey}-${item.page}`}
                      className={`pdf-fan-card ${cardTierClass(index)}`}
                      style={style}
                    >
                      <div className={`pdf-fan-card-flight strike-slot-${index}`}>
                        <div
                          className="pdf-fan-card-paper"
                          role="button"
                          tabIndex={0}
                          title={`第 ${item.page} 页 / 共 ${manifest?.totalPages ?? visiblePages.length} 页 — 点击打开项目`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onOpenProject();
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              onOpenProject();
                            }
                          }}
                        >
                          <img
                            src={item.url}
                            alt={`${projectName} 第 ${item.page} 页`}
                            loading="eager"
                            decoding="async"
                            draggable={false}
                          />
                          <span className="pdf-fan-white-flash" aria-hidden="true" />
                          <button
                            type="button"
                            className="pdf-fan-zoom-btn"
                            title={`放大查看第 ${item.page} 页`}
                            aria-label={`放大查看第 ${item.page} 页`}
                            onClick={(event) => {
                              event.stopPropagation();
                              setLightboxIndex(index);
                            }}
                          >
                            <ZoomIn size={13} aria-hidden="true" />
                          </button>
                          <span className="pdf-fan-page-badge">P{item.page}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}

            {remainingPages > 0 && (
              <button
                type="button"
                className="pdf-fan-more-card"
                style={{ width: Math.round(62 * fitScale), height: Math.round(138 * fitScale) }}
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenProject();
                }}
              >
                <FileText size={16} aria-hidden="true" />
                <strong>+{remainingPages} 页</strong>
                <span>进入查看</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {lightboxIndex !== null && visiblePages[lightboxIndex] && (
        <div
          className="pdf-fan-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`${projectName} 高清预览`}
          onClick={() => setLightboxIndex(null)}
        >
          <div className="pdf-fan-lightbox" onClick={(event) => event.stopPropagation()}>
            <div className="pdf-fan-lightbox-bar">
              <div className="pdf-fan-lightbox-title">
                <strong>{projectName}</strong>
                <span>第 {visiblePages[lightboxIndex].page} 页 / 共 {manifest?.totalPages ?? visiblePages.length} 页</span>
              </div>
              <div className="pdf-fan-lightbox-actions">
                <button
                  type="button"
                  className="pdf-fan-lightbox-open"
                  onClick={() => {
                    setLightboxIndex(null);
                    onOpenProject();
                  }}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  进入编辑
                </button>
                <button
                  type="button"
                  className="pdf-fan-lightbox-close"
                  aria-label="关闭预览"
                  onClick={() => setLightboxIndex(null)}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
            </div>
            <div className="pdf-fan-lightbox-stage">
              <button
                type="button"
                className="pdf-fan-lightbox-nav"
                disabled={lightboxIndex <= 0}
                aria-label="上一页"
                onClick={() => setLightboxIndex((i) => i !== null && i > 0 ? i - 1 : i)}
              >
                <ChevronLeft size={22} />
              </button>
              <img
                src={visiblePages[lightboxIndex].url}
                alt={`${projectName} 第 ${visiblePages[lightboxIndex].page} 页`}
              />
              <button
                type="button"
                className="pdf-fan-lightbox-nav"
                disabled={lightboxIndex >= visiblePages.length - 1}
                aria-label="下一页"
                onClick={() => setLightboxIndex((i) => i !== null && i < visiblePages.length - 1 ? i + 1 : i)}
              >
                <ChevronRight size={22} />
              </button>
            </div>
          </div>
        </div>
      )}
    </>,
    document.body
  );
}
