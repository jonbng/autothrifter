"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"

import { CameraFeed } from "@/components/camera-feed"
import { SimilarItems } from "@/components/similar-items"
import { ACTIVE_STEP_SCROLL_DURATION_MS, StepList } from "@/components/step-list"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { URDFViewer } from "@/components/urdf-viewer"
import { useRobotJoints } from "@/lib/robot-api"
import {
  CONDITION_LABELS,
  PIPELINE_STEPS,
  type Scan,
  type SimilarProduct,
  type ScanStatus,
} from "@/lib/scans"
import { cn } from "@/lib/utils"

const COMPS_PHASE_START_IDX = PIPELINE_STEPS.indexOf("searching_comps")
const COMPS_PHASE_END_IDX = PIPELINE_STEPS.indexOf("comps_ready")
const LISTING_PHASE_START_IDX = PIPELINE_STEPS.indexOf("generating_listing")

function pipelineStepIndex(status: ScanStatus): number {
  const i = PIPELINE_STEPS.indexOf(status)
  return i < 0 ? 0 : i
}

type Props = {
  scan: Scan
  similar: SimilarProduct[]
  /** When true, cycle through pipeline steps for UI preview (`?test=true`). */
  testDemo?: boolean
}

type JointStatus = ReturnType<typeof useRobotJoints>

const LEFT_MIN_PCT = 22
const LEFT_MAX_PCT = 78

const TEST_STEP_MS = 2200

function fallbackCardOverlapPx(): number {
  if (typeof window === "undefined") return 352
  return Math.min(22 * 16, window.innerHeight * 0.52)
}

/** Pixels of the scroll area's viewport covered by the bottom overlay (card + gradient). */
function scrollViewportOverlapPx(
  scrollEl: HTMLElement,
  overlayEl: HTMLElement
): number {
  const c = scrollEl.getBoundingClientRect()
  const o = overlayEl.getBoundingClientRect()
  const top = Math.max(c.top, o.top)
  const bottom = Math.min(c.bottom, o.bottom)
  return Math.max(0, Math.round(bottom - top))
}

function easeInOutCubic(t: number) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

function scrollActiveStepAboveOverlay(
  scrollEl: HTMLElement,
  stepEl: HTMLElement,
  overlapPx: number,
  opts: { smooth: boolean; isCancelled?: () => boolean }
) {
  const gapPx = 10
  const cRect = scrollEl.getBoundingClientRect()
  const sRect = stepEl.getBoundingClientRect()
  const stepBottom =
    scrollEl.scrollTop + (sRect.top - cRect.top) + sRect.height

  const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight)
  const minScrollForBottom =
    stepBottom - scrollEl.clientHeight + overlapPx + gapPx
  const nextTop = Math.min(Math.max(0, minScrollForBottom), maxScroll)

  if (!opts.smooth) {
    scrollEl.scrollTo({ top: nextTop, behavior: "instant" })
    return
  }

  const start = scrollEl.scrollTop
  const delta = nextTop - start
  if (Math.abs(delta) < 0.5) return

  const duration = ACTIVE_STEP_SCROLL_DURATION_MS
  const t0 = performance.now()

  const tick = (now: number) => {
    if (opts.isCancelled?.()) return
    const elapsed = now - t0
    const u = Math.min(1, elapsed / duration)
    scrollEl.scrollTop = start + delta * easeInOutCubic(u)
    if (u < 1) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

export function LiveTaskPanel({ scan, similar, testDemo = false }: Props) {
  const [demoStepIdx, setDemoStepIdx] = useState(0)
  const joints = useRobotJoints()

  useEffect(() => {
    if (!testDemo) return
    const id = window.setInterval(() => {
      setDemoStepIdx((i) => (i + 1) % PIPELINE_STEPS.length)
    }, TEST_STEP_MS)
    return () => window.clearInterval(id)
  }, [testDemo])

  const status: ScanStatus = testDemo
    ? PIPELINE_STEPS[demoStepIdx]!
    : scan.status
  const [leftPct, setLeftPct] = useState(50)
  const containerRef = useRef<HTMLDivElement>(null)

  const clampLeftPct = useCallback((pct: number) => {
    return Math.min(LEFT_MAX_PCT, Math.max(LEFT_MIN_PCT, pct))
  }, [])

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const el = containerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const pct = ((clientX - rect.left) / rect.width) * 100
      setLeftPct(clampLeftPct(pct))
    },
    [clampLeftPct]
  )

  const onSeparatorPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    updateFromClientX(e.clientX)
  }

  const onSeparatorPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    updateFromClientX(e.clientX)
  }

  const onSeparatorPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
  }

  return (
    <div
      ref={containerRef}
      className="flex min-h-0 flex-1 flex-col lg:flex-row"
      style={{ ["--live-left-pct" as string]: `${leftPct}%` }}
    >
      <section className="flex min-h-0 min-w-0 w-full shrink-0 flex-1 flex-col bg-background lg:w-[var(--live-left-pct)] lg:min-w-[22%] lg:max-w-[78%] lg:flex-none">
        <LiveLeftColumn scan={scan} status={status} testDemo={testDemo} />
      </section>

      <div
        role="separator"
        aria-orientation="vertical"
        aria-valuemin={LEFT_MIN_PCT}
        aria-valuemax={LEFT_MAX_PCT}
        aria-valuenow={Math.round(leftPct)}
        tabIndex={0}
        className="relative hidden w-2 shrink-0 cursor-col-resize touch-none select-none lg:block"
        onPointerDown={onSeparatorPointerDown}
        onPointerMove={onSeparatorPointerMove}
        onPointerUp={onSeparatorPointerUp}
        onPointerCancel={onSeparatorPointerUp}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") {
            e.preventDefault()
            setLeftPct((p) => clampLeftPct(p - 2))
          } else if (e.key === "ArrowRight") {
            e.preventDefault()
            setLeftPct((p) => clampLeftPct(p + 2))
          }
        }}
      />

      <aside className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        <LiveRightColumn
          similar={similar}
          joints={joints}
          status={status}
          testDemo={testDemo}
        />
      </aside>
    </div>
  )
}

function PanelHeading({
  eyebrow,
  title,
  afterTitle,
  trailing,
}: {
  eyebrow: string
  title: string
  afterTitle?: ReactNode
  trailing?: ReactNode
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="text-muted-foreground text-[11px] font-medium uppercase tracking-wide">
          {eyebrow}
        </p>
        <div className="mt-0.5 flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
          {afterTitle}
        </div>
      </div>
      {trailing}
    </div>
  )
}

function LiveLeftColumn({
  scan,
  status,
  testDemo,
}: {
  scan: Scan
  status: ScanStatus
  testDemo: boolean
}) {
  const stepIdx = PIPELINE_STEPS.indexOf(status)
  const safeStepIdx = stepIdx < 0 ? 0 : stepIdx
  const listingUnlocked =
    !testDemo ||
    pipelineStepIndex(status) >= LISTING_PHASE_START_IDX
  const currentStepRef = useRef<HTMLLIElement>(null)
  const didMountScrollRef = useRef(false)
  const prevStatusRef = useRef(status)
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const [measuredOverlapPx, setMeasuredOverlapPx] = useState(0)

  useLayoutEffect(() => {
    const scrollEl = scrollAreaRef.current
    const overlayEl = overlayRef.current
    if (!scrollEl || !overlayEl) return

    const update = () => {
      const h = scrollViewportOverlapPx(scrollEl, overlayEl)
      setMeasuredOverlapPx((prev) => (prev === h ? prev : h))
    }

    update()
    const ro = new ResizeObserver(update)
    ro.observe(scrollEl)
    ro.observe(overlayEl)
    return () => ro.disconnect()
  }, [])

  const bottomReservePx =
    measuredOverlapPx > 0 ? measuredOverlapPx : fallbackCardOverlapPx()

  useLayoutEffect(() => {
    const scrollEl = scrollAreaRef.current
    const stepEl = currentStepRef.current
    if (!scrollEl || !stepEl) return

    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    const statusChanged = prevStatusRef.current !== status
    prevStatusRef.current = status

    const smooth =
      !reduceMotion &&
      didMountScrollRef.current &&
      statusChanged

    let cancelled = false
    scrollActiveStepAboveOverlay(scrollEl, stepEl, bottomReservePx, {
      smooth,
      isCancelled: () => cancelled,
    })
    didMountScrollRef.current = true
    return () => {
      cancelled = true
    }
  }, [status, bottomReservePx])

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollAreaRef}
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pt-4 sm:px-5 sm:pt-5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          measuredOverlapPx <= 0 && "pb-[min(22rem,52vh)]"
        )}
        style={
          measuredOverlapPx > 0
            ? { paddingBottom: measuredOverlapPx }
            : undefined
        }
      >
        <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
          <div>
            <p className="text-muted-foreground text-[11px] font-medium uppercase tracking-wide">
              Current status
            </p>
            <h2 className="mt-0.5 text-lg font-semibold tracking-tight">
              Step {safeStepIdx + 1} of {PIPELINE_STEPS.length}
              {testDemo ? (
                <span className="text-muted-foreground ml-2 text-xs font-normal normal-case">
                  (demo)
                </span>
              ) : null}
            </h2>
          </div>
          <span className="text-muted-foreground rounded-md border border-border/60 bg-muted/50 px-2 py-0.5 font-mono text-[10px]">
            {scan.id.slice(0, 8)}
          </span>
        </div>
        <StepList currentStatus={status} currentStepRef={currentStepRef} />
      </div>

      <div
        ref={overlayRef}
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-background/80 via-background/40 to-transparent pt-24 pb-6 sm:pb-8"
      >
        <div className="pointer-events-auto mx-4 min-w-0 overflow-hidden rounded-xl border border-border/60 bg-background shadow-[0_0_72px_-12px_rgb(0_0_0_/_0.07),0_0_28px_-8px_rgb(0_0_0_/_0.04)] dark:shadow-[0_0_72px_-12px_rgb(0_0_0_/_0.275),0_0_28px_-8px_rgb(0_0_0_/_0.175)] sm:mx-6">
          <ProductCard
            scan={scan}
            gateMarketplaceFields={testDemo && !listingUnlocked}
          />
        </div>
      </div>
    </div>
  )
}

function ProductCard({
  scan,
  gateMarketplaceFields = false,
}: {
  scan: Scan
  /** When true (`?test=true` before listing draft), hide title/price/description. */
  gateMarketplaceFields?: boolean
}) {
  const condition =
    scan.condition != null ? CONDITION_LABELS[scan.condition] : null

  const details: Array<[string, string | null]> = [
    ["Brand", scan.brand],
    ["Size", scan.size],
    ["Condition", condition],
    ["Color", scan.color],
    ["Material", scan.material],
    ["Category", scan.category],
    ["Model", scan.model],
    ["Package size", scan.package_size],
  ]
  const visibleDetails = details.filter(([, v]) => Boolean(v)).slice(0, 6)

  return (
    <div className="flex min-w-0 flex-col sm:flex-row">
      {/* Image Section */}
      <div className="w-full min-w-0 shrink-0 p-3 sm:w-auto sm:self-start sm:p-4">
        <div
          className={cn(
            "relative mx-auto w-full min-w-0 max-w-[8rem] overflow-hidden rounded-lg bg-muted/30",
            /* explicit 4:5 heights — iPad Safari often collapses padding-aspect + abspos img in flex */
            "h-40 sm:mx-0 sm:max-w-none sm:h-40 sm:w-32 sm:shrink-0 md:h-[11.25rem] md:w-36 lg:h-[12.5rem] lg:w-40 xl:h-60 xl:w-48"
          )}
        >
          {scan.photos?.[0] ? (
            <img
              src={scan.photos[0]}
              alt={scan.title ?? "Scanned item"}
              className="absolute inset-0 h-full w-full object-cover"
              decoding="async"
            />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center">
              <div className="h-8 w-8 rounded-full border border-dashed border-muted-foreground/30" />
            </div>
          )}

          {/* Mobile Badge Overlay */}
          <div className="absolute top-3 left-3 sm:hidden">
            <span className="rounded-md bg-background/95 px-2 py-1 text-xs font-medium text-foreground shadow-sm backdrop-blur-md">
              Live Scan
            </span>
          </div>

          {/* Price Badge for mobile */}
          {!gateMarketplaceFields && scan.price ? (
            <div className="absolute bottom-3 right-3 sm:hidden">
              <div className="rounded-md bg-background/95 px-2.5 py-1 shadow-sm backdrop-blur-md">
                <span className="text-sm font-medium text-foreground">
                  {scan.price} DKK
                </span>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Info Section */}
      <div className="flex min-w-0 flex-1 flex-col p-5">
        <div className="mb-4 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="mb-1.5 flex items-center gap-2">
              <span className="flex h-2 w-2 rounded-full bg-blue-500" />
              <span className="text-xs font-medium text-muted-foreground">
                Scanning in progress
              </span>
            </div>
            {gateMarketplaceFields ? (
              <div className="rounded-lg border border-dashed border-border/70 bg-muted/15 px-3 py-3">
                <p className="text-sm font-medium text-muted-foreground">
                  Listing not available yet
                </p>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground/80">
                  Title, price, and description appear on this card once drafting
                  begins.
                </p>
              </div>
            ) : (
              <h3 className="text-lg font-semibold tracking-tight text-foreground line-clamp-2">
                {scan.title ?? "Identifying item…"}
              </h3>
            )}
          </div>

          {!gateMarketplaceFields && scan.price ? (
            <div className="hidden shrink-0 text-right sm:block">
              <div className="text-xl font-semibold tracking-tight text-foreground">
                {scan.price}
              </div>
              <div className="text-xs text-muted-foreground">DKK</div>
            </div>
          ) : null}
        </div>

        {/* Clean Details Grid */}
        {visibleDetails.length > 0 && (
          <div className="mb-4 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
            {visibleDetails.map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="text-[11px] font-medium text-muted-foreground">
                  {label}
                </dt>
                <dd className="truncate text-sm text-foreground">{value}</dd>
              </div>
            ))}
          </div>
        )}

        {/* Description */}
        {!gateMarketplaceFields && scan.description ? (
          <div className="mt-auto border-t border-border/50 pt-4">
            <p className="line-clamp-2 text-sm text-foreground/80">
              {scan.description}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  )
}


function TestSectionUnavailable({
  title,
  description,
}: {
  title: string
  description: string
}) {
  return (
    <div
      className="flex min-h-[8.5rem] flex-col items-center justify-center rounded-xl border border-dashed border-border/70 bg-muted/20 px-4 py-8 text-center"
      role="status"
    >
      <p className="text-sm font-medium text-muted-foreground">{title}</p>
      <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-muted-foreground/80">
        {description}
      </p>
    </div>
  )
}

function LiveRightColumn({
  similar,
  joints,
  status,
  testDemo,
}: {
  similar: SimilarProduct[]
  joints: JointStatus
  status: ScanStatus
  testDemo: boolean
}) {
  const [liveViewTab, setLiveViewTab] = useState<"camera" | "twin">("camera")
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const [measuredOverlapPx, setMeasuredOverlapPx] = useState(0)

  useLayoutEffect(() => {
    const scrollEl = scrollAreaRef.current
    const overlayEl = overlayRef.current
    if (!scrollEl || !overlayEl) return

    const update = () => {
      const h = scrollViewportOverlapPx(scrollEl, overlayEl)
      setMeasuredOverlapPx((prev) => (prev === h ? prev : h))
    }

    update()
    const ro = new ResizeObserver(update)
    ro.observe(scrollEl)
    ro.observe(overlayEl)
    return () => ro.disconnect()
  }, [])

  const stepIdx = pipelineStepIndex(status)
  const compsUnlocked =
    stepIdx >= COMPS_PHASE_START_IDX && stepIdx <= COMPS_PHASE_END_IDX

  const similarHeadingExtra =
    testDemo || similar.length === 0 ? null : (
      <span className="text-muted-foreground rounded-md border border-border/60 bg-muted/50 px-2 py-0.5 text-[11px] font-medium tabular-nums">
        {similar.length} {similar.length === 1 ? "match" : "matches"}
      </span>
    )

  const similarHeadingExtraTest =
    testDemo && compsUnlocked && similar.length > 0 ? (
      <span className="text-muted-foreground rounded-md border border-border/60 bg-muted/50 px-2 py-0.5 text-[11px] font-medium tabular-nums">
        {similar.length} {similar.length === 1 ? "match" : "matches"}
      </span>
    ) : null

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollAreaRef}
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pt-4 pb-4 sm:px-5 sm:pt-5 sm:pb-5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          measuredOverlapPx <= 0 && "pb-[min(32rem,65vh)]"
        )}
        style={
          measuredOverlapPx > 0
            ? { paddingBottom: measuredOverlapPx }
            : undefined
        }
      >
        <div className="min-w-0 space-y-3">
          <PanelHeading
            eyebrow="Market"
            title="Similar products"
            afterTitle={testDemo ? similarHeadingExtraTest : similarHeadingExtra}
          />
          {testDemo && !compsUnlocked ? (
            <TestSectionUnavailable
              title="Not available yet"
              description={
                stepIdx < COMPS_PHASE_START_IDX
                  ? "Comparable listings appear once the pipeline reaches the search step."
                  : "Comparables are folded away while the listing is drafted and published."
              }
            />
          ) : (
            <SimilarItems items={similar} />
          )}
        </div>
      </div>

      <div
        ref={overlayRef}
        className="pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-background/80 via-background/40 to-transparent pt-24 pb-4 sm:pb-5"
      >
        <div className="pointer-events-auto min-w-0 px-4 sm:px-5">
          <Tabs
            value={liveViewTab}
            onValueChange={(v) => setLiveViewTab(v as "camera" | "twin")}
            className={cn(
              "relative overflow-hidden rounded-xl border border-border/60 bg-background shadow-[0_0_72px_-12px_rgb(0_0_0_/_0.07),0_0_28px_-8px_rgb(0_0_0_/_0.04)] dark:shadow-[0_0_72px_-12px_rgb(0_0_0_/_0.275),0_0_28px_-8px_rgb(0_0_0_/_0.175)]"
            )}
          >
            <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start justify-between gap-2 p-3">
              <TabsList
                variant="default"
                className="pointer-events-auto h-8 border border-border/60 bg-background/90 p-0.5 shadow-sm backdrop-blur-md"
              >
                <TabsTrigger value="camera" className="px-2.5 text-xs">
                  Camera
                </TabsTrigger>
                <TabsTrigger value="twin" className="px-2.5 text-xs">
                  Digital twin
                </TabsTrigger>
              </TabsList>
              {liveViewTab === "twin" ? (
                <div className="pointer-events-auto">
                  <JointHealth status={joints.status} />
                </div>
              ) : null}
            </div>
            <TabsContent value="camera" className="m-0 mt-0 outline-none">
              <div className="flex justify-center overflow-hidden bg-black">
                <CameraFeed className="aspect-square w-full max-w-[40vh] min-h-0 min-w-0" />
              </div>
            </TabsContent>
            <TabsContent value="twin" className="m-0 mt-0 outline-none">
              <div className="flex justify-center overflow-hidden bg-muted/20">
                <URDFViewer
                  url="/urdf/TRLC-DK1-Follower.urdf"
                  jointPositions={joints.positions}
                  className="relative aspect-square w-full max-w-[40vh] min-h-0 min-w-0"
                />
              </div>
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  )
}

function JointHealth({
  status,
}: {
  status: "idle" | "connecting" | "live" | "error"
}) {
  const statusConfig = {
    live: {
      dot: "bg-emerald-500",
      label: "Live",
    },
    connecting: { dot: "bg-amber-500 animate-pulse", label: "Connecting" },
    error: { dot: "bg-red-500", label: "Error" },
    idle: { dot: "bg-muted-foreground/50", label: "Idle" },
  }

  const { dot, label } = statusConfig[status]

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 py-1 text-[10px] font-medium uppercase tracking-wide"
      )}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", dot)} />
      {label}
    </span>
  )
}
