"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"

import { Check, ChevronDown, ChevronUp } from "lucide-react"
import { AnimatePresence, motion } from "motion/react"
import { useRouter } from "next/navigation"

import { CameraFeed, DevLoopVideoFeed } from "@/components/camera-feed"
import { SimilarItems } from "@/components/similar-items"
import {
  scrollDurationMsForDelta,
  StepList,
  usePrefersReducedMotion,
} from "@/components/step-list"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { URDFViewer } from "@/components/urdf-viewer"
import { useScanRealtime } from "@/hooks/use-scan-realtime"
import { getRobotApiUrl, useRobotJoints } from "@/lib/robot-api"
import { useScanSettings } from "@/lib/scan-settings"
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
  /** When true, show looped local dev video instead of the robot MJPEG stream (`?dev=true`). */
  devMode?: boolean
}

type JointStatus = ReturnType<typeof useRobotJoints>

const LEFT_MIN_PCT = 22
const LEFT_MAX_PCT = 78

const TEST_STEP_MS = 2200

/** Live view scale — spring so expand/collapse feel tactile without overshooting past 0. */
const LIVE_PANEL_TRANSITION = {
  type: "spring" as const,
  stiffness: 540,
  damping: 40,
  mass: 0.72,
}

/** Matches step-list / modern panel motion — slow end, no snap */
const similarHeadingEase: [number, number, number, number] = [0.16, 1, 0.3, 1]

/** Floating listing card — slide up without layout thrash (transform-only; stable scroll overlap) */
const LISTING_CARD_ENTRANCE = {
  type: "spring" as const,
  stiffness: 380,
  damping: 34,
  mass: 0.78,
  delay: 0.5  ,
}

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

function computeScrollTarget(
  scrollEl: HTMLElement,
  stepEl: HTMLElement,
  overlapPx: number
): number {
  const gapPx = 10
  const cRect = scrollEl.getBoundingClientRect()
  const sRect = stepEl.getBoundingClientRect()
  const stepBottom =
    scrollEl.scrollTop + (sRect.top - cRect.top) + sRect.height

  const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight)
  const minScrollForBottom =
    stepBottom - scrollEl.clientHeight + overlapPx + gapPx
  return Math.min(Math.max(0, minScrollForBottom), maxScroll)
}

type ScrollHandle = { updateTarget: (overlapPx: number) => void }

function scrollActiveStepAboveOverlay(
  scrollEl: HTMLElement,
  stepEl: HTMLElement,
  overlapPx: number,
  opts: {
    smooth: boolean
    /** When set, duration is derived from scroll distance using step-list tuning. */
    durationKind?: "step" | "reserve"
    durationMs?: number
    isCancelled?: () => boolean
  }
): ScrollHandle {
  let target = computeScrollTarget(scrollEl, stepEl, overlapPx)

  const updateTarget = (nextOverlapPx: number) => {
    target = computeScrollTarget(scrollEl, stepEl, nextOverlapPx)
  }

  if (!opts.smooth) {
    scrollEl.scrollTo({ top: target, behavior: "instant" })
    return { updateTarget }
  }

  const start = scrollEl.scrollTop
  const initialDelta = target - start
  if (Math.abs(initialDelta) < 0.5) return { updateTarget }

  const duration =
    opts.durationMs ??
    scrollDurationMsForDelta(initialDelta, opts.durationKind ?? "step")
  const t0 = performance.now()

  const tick = (now: number) => {
    if (opts.isCancelled?.()) return
    const elapsed = now - t0
    const u = Math.min(1, elapsed / duration)
    const eased = easeInOutCubic(u)
    // Lerp from start toward the (possibly updated) target
    scrollEl.scrollTop = start + (target - start) * eased
    if (u < 1) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  return { updateTarget }
}

/** Backdrop + card entrance for the posted-success overlay. */
const OVERLAY_BACKDROP_TRANSITION = {
  duration: 0.5,
  ease: [0.16, 1, 0.3, 1] as [number, number, number, number],
}

const OVERLAY_CARD_TRANSITION = {
  type: "spring" as const,
  stiffness: 320,
  damping: 32,
  mass: 0.85,
}

function SuccessOverlay({
  scan,
  prefersReducedMotion,
  devMode,
}: {
  scan: Scan
  prefersReducedMotion: boolean
  devMode: boolean
}) {
  const router = useRouter()
  const [starting, setStarting] = useState(false)
  const { skipArm, useLocalCam } = useScanSettings()

  const handleNewScan = async () => {
    if (starting) return
    setStarting(true)
    try {
      const base = getRobotApiUrl()?.replace(/\/$/, "") ?? ""
      const res = await fetch(`${base}/task/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skip_ai: skipArm, use_local_camera: useLocalCam }),
      })
      const data = await res.json()
      const qs = useLocalCam ? "?dev=true" : ""
      router.push(`/live/${data.scan_id}${qs}`)
    } catch {
      setStarting(false)
    }
  }

  return (
    <motion.div
      className="absolute inset-0 z-[100] flex items-center justify-center p-4"
      initial={prefersReducedMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={OVERLAY_BACKDROP_TRANSITION}
    >
      {/* Dimmed + blurred backdrop */}
      <div className="absolute inset-0 bg-background/60 backdrop-blur-xl dark:bg-black/70" />

      {/* Centered content */}
      <motion.div
        className="relative z-10 flex w-full max-w-xl flex-col items-center gap-8"
        initial={prefersReducedMotion ? false : { opacity: 0, y: 40, scale: 0.95 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, scale: 0.95 }}
        transition={prefersReducedMotion ? { duration: 0 } : OVERLAY_CARD_TRANSITION}
      >
        {/* Success badge & Header */}
        <div className="flex flex-col items-center gap-5">
          <div className="relative">
            {/* Halo ring */}
            <motion.div
              className="absolute inset-0 rounded-full bg-emerald-500/20 blur-2xl"
              initial={{ scale: 0.8, opacity: 0 }}
              animate={{ scale: 1.5, opacity: 1 }}
              transition={{ delay: 0.2, duration: 2, repeat: Infinity, repeatType: "reverse" }}
            />
            <div className="relative flex h-20 w-20 items-center justify-center rounded-full bg-emerald-500 shadow-xl shadow-emerald-500/40">
              <Check className="h-10 w-10 text-white stroke-[3]" />
            </div>
          </div>
          <div className="text-center">
            <h2 className="text-3xl font-bold tracking-tight text-foreground dark:text-white">
              Listed on Vinted
            </h2>
            <p className="mt-2 text-base text-muted-foreground">
              Your item is now live and visible to millions of buyers.
            </p>
          </div>
        </div>

        {/* Highlighted Product Result */}
        <div className="w-full">
          <motion.div
            className="overflow-hidden rounded-2xl border border-border/50 bg-card shadow-[0_32px_64px_-16px_rgba(0,0,0,0.15)] dark:shadow-[0_32px_64px_-16px_rgba(0,0,0,0.4)]"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.3 }}
          >
            <ProductCard scan={scan} posted />
          </motion.div>
        </div>

        {/* Action buttons */}
        <div className="flex w-full flex-col gap-4 sm:flex-row sm:justify-center">
          <Button
            onClick={handleNewScan}
            disabled={starting}
            size="lg"
            className="h-13 flex-1 rounded-xl px-8 text-base font-semibold shadow-lg shadow-primary/25 sm:max-w-[240px]"
          >
            {starting ? "Initializing…" : "Start next scan"}
          </Button>
          <Button
            variant="outline"
            size="lg"
            onClick={() => router.push("/")}
            className="h-13 flex-1 rounded-xl border-border bg-background px-8 text-base font-medium shadow-sm hover:bg-muted sm:max-w-[240px]"
          >
            Back to overview
          </Button>
        </div>
      </motion.div>
    </motion.div>
  )
}

export function LiveTaskPanel({
  scan,
  similar,
  testDemo = false,
  devMode = false,
}: Props) {
  const [demoStepIdx, setDemoStepIdx] = useState(0)
  const joints = useRobotJoints()
  const realtime = useScanRealtime(scan, similar)

  // Use realtime data unless in test-demo mode.
  const liveScan = testDemo ? scan : realtime.scan
  const liveSimilar = testDemo ? similar : realtime.similar

  useEffect(() => {
    if (!testDemo) return
    const id = window.setInterval(() => {
      setDemoStepIdx((i) => (i + 1) % PIPELINE_STEPS.length)
    }, TEST_STEP_MS)
    return () => window.clearInterval(id)
  }, [testDemo])

  const status: ScanStatus = testDemo
    ? PIPELINE_STEPS[demoStepIdx]!
    : liveScan.status
  /** In test demo, omit fetched comps until the pipeline reaches search — matches real timing. */
  const similarForRightColumn =
    testDemo && pipelineStepIndex(status) < COMPS_PHASE_START_IDX
      ? []
      : liveSimilar
  const isPosted = status === "posted"
  const prefersReducedMotion = usePrefersReducedMotion()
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
        <LiveLeftColumn scan={liveScan} status={status} testDemo={testDemo} />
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
          similar={similarForRightColumn}
          joints={joints}
          status={status}
          testDemo={testDemo}
          devMode={devMode}
        />
      </aside>

      <AnimatePresence>
        {isPosted && (
          <SuccessOverlay
            scan={liveScan}
            prefersReducedMotion={prefersReducedMotion}
            devMode={devMode}
          />
        )}
      </AnimatePresence>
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
  const hasListingPreview = Boolean(scan.title?.trim() || scan.photos?.[0])
  const showListingCard = listingUnlocked && hasListingPreview
  const currentStepRef = useRef<HTMLLIElement>(null)
  const didMountScrollRef = useRef(false)
  const prevStatusRef = useRef(status)
  const prevBottomReserveRef = useRef<number | null>(null)
  const scrollHandleRef = useRef<ScrollHandle | null>(null)
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const [measuredOverlapPx, setMeasuredOverlapPx] = useState(0)
  const prefersReducedMotion = usePrefersReducedMotion()

  useLayoutEffect(() => {
    if (!showListingCard) {
      setMeasuredOverlapPx(0)
      return
    }
    const scrollEl = scrollAreaRef.current
    const overlayEl = overlayRef.current
    if (!scrollEl || !overlayEl) return

    let rafId: number | null = null
    const update = () => {
      if (rafId !== null) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        rafId = null
        const h = scrollViewportOverlapPx(scrollEl, overlayEl)
        setMeasuredOverlapPx((prev) => (prev === h ? prev : h))
      })
    }

    update()
    const ro = new ResizeObserver(update)
    ro.observe(scrollEl)
    ro.observe(overlayEl)
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId)
      ro.disconnect()
    }
  }, [showListingCard])

  const bottomReservePx = !showListingCard
    ? 0
    : measuredOverlapPx > 0
      ? measuredOverlapPx
      : fallbackCardOverlapPx()

  useLayoutEffect(() => {
    const scrollEl = scrollAreaRef.current
    const stepEl = currentStepRef.current
    if (!scrollEl || !stepEl) return

    const statusChanged = prevStatusRef.current !== status
    const reserveChanged =
      prevBottomReserveRef.current !== null &&
      prevBottomReserveRef.current !== bottomReservePx
    prevStatusRef.current = status
    prevBottomReserveRef.current = bottomReservePx

    // If a scroll animation is already running, just retarget it — don't cancel & restart.
    if (!statusChanged && reserveChanged && scrollHandleRef.current) {
      scrollHandleRef.current.updateTarget(bottomReservePx)
      return
    }

    const smooth =
      !prefersReducedMotion &&
      didMountScrollRef.current &&
      (statusChanged || reserveChanged)

    let cancelled = false
    scrollHandleRef.current = scrollActiveStepAboveOverlay(
      scrollEl,
      stepEl,
      bottomReservePx,
      {
        smooth,
        durationKind: statusChanged ? "step" : "reserve",
        isCancelled: () => cancelled,
      }
    )
    didMountScrollRef.current = true
    return () => {
      cancelled = true
      scrollHandleRef.current = null
    }
  }, [status, bottomReservePx, prefersReducedMotion])

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollAreaRef}
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pt-4 sm:px-5 sm:pt-5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          showListingCard &&
            measuredOverlapPx <= 0 &&
            "pb-[min(22rem,52vh)]"
        )}
        style={
          showListingCard && measuredOverlapPx > 0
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

      {showListingCard ? (
        <div
          ref={overlayRef}
          className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-background/80 via-background/40 to-transparent pt-24 pb-4 sm:pb-5"
        >
          <div className="pointer-events-auto w-full min-w-0 px-4 sm:px-5">
            <motion.div
              className="min-w-0 overflow-hidden rounded-lg border border-border/40 bg-background/95 shadow-[0_12px_40px_-16px_rgb(0_0_0_/_0.06),0_4px_16px_-8px_rgb(0_0_0_/_0.03)] backdrop-blur-sm dark:border-border/30 dark:bg-background/90 dark:shadow-[0_12px_40px_-16px_rgb(0_0_0_/_0.2),0_4px_16px_-8px_rgb(0_0_0_/_0.12)]"
              initial={
                prefersReducedMotion ? false : { opacity: 0, y: 28 }
              }
              animate={{ opacity: 1, y: 0 }}
              transition={
                prefersReducedMotion
                  ? { duration: 0 }
                  : LISTING_CARD_ENTRANCE
              }
            >
              <ProductCard scan={scan} compact />
            </motion.div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function ProductCard({
  scan,
  posted = false,
  compact = false,
}: {
  scan: Scan
  posted?: boolean
  /** Lighter, smaller styling for the floating live-view card */
  compact?: boolean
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
    <div
      className={cn(
        "flex min-w-0 flex-col sm:flex-row",
        compact
          ? "gap-3 p-3 sm:gap-4 sm:p-4"
          : "gap-4 p-4 sm:gap-6 sm:p-5",
        posted && "bg-gradient-to-br from-background to-emerald-50/20 dark:to-emerald-950/10"
      )}
    >
      {/* Image Section */}
      <div className="w-full min-w-0 shrink-0 sm:w-auto">
        <div
          className={cn(
            "relative mx-auto w-full min-w-0 max-w-[10rem] overflow-hidden bg-muted/50 shadow-sm",
            compact
              ? "rounded-lg h-40 sm:mx-0 sm:max-w-none sm:h-36 sm:w-32 md:h-44 md:w-36 lg:h-48 lg:w-40 xl:h-52 xl:w-44"
              : "rounded-xl h-48 sm:mx-0 sm:max-w-none sm:h-44 sm:w-36 md:h-52 md:w-44 lg:h-56 lg:w-48 xl:h-64 xl:w-56"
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
              <div className="h-10 w-10 rounded-full border border-dashed border-muted-foreground/30 animate-pulse" />
            </div>
          )}

          {/* Status Badge Overlay */}
          <div className={cn("absolute left-3", compact ? "top-2" : "top-3")}>
             <span
               className={cn(
                 "inline-flex items-center gap-1 rounded-full uppercase shadow-sm backdrop-blur-md",
                 compact
                   ? "px-2 py-0.5 text-[9px] font-medium tracking-wide"
                   : "gap-1.5 px-2.5 py-1 text-[10px] font-bold tracking-wider",
                 posted
                   ? "bg-emerald-500/90 text-white"
                   : "bg-background/95 text-foreground"
               )}
             >
                {posted ? (
                  <>
                    <Check className="size-3 stroke-[3]" />
                    Live
                  </>
                ) : (
                  "Scanning"
                )}
             </span>
          </div>

          {/* Price Badge Overlay */}
          {scan.price ? (
            <div
              className={cn(
                "absolute right-3 sm:hidden",
                compact ? "bottom-2" : "bottom-3"
              )}
            >
              <div
                className={cn(
                  "rounded-md bg-background/95 shadow-sm backdrop-blur-md border border-white/10",
                  compact ? "px-2 py-1" : "rounded-lg px-3 py-1.5 shadow-md"
                )}
              >
                <span
                  className={cn(
                    "text-foreground tabular-nums",
                    compact ? "text-sm font-medium" : "text-base font-bold"
                  )}
                >
                  {scan.price} DKK
                </span>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Info Section */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div
          className={cn(
            "flex items-start justify-between gap-3",
            compact ? "mb-3" : "mb-5 gap-4"
          )}
        >
          <div className="min-w-0">
            <div className={cn("flex items-center gap-2", compact ? "mb-1" : "mb-2")}>
              <span
                className={cn(
                  "flex rounded-full",
                  compact ? "h-1.5 w-1.5" : "h-2 w-2",
                  posted ? "bg-emerald-500 animate-pulse" : "bg-blue-500"
                )}
              />
              <span
                className={cn(
                  "uppercase text-muted-foreground",
                  compact
                    ? "text-[10px] font-medium tracking-wide"
                    : "text-[11px] font-semibold tracking-wider"
                )}
              >
                {posted ? "Posted to Vinted" : "Analysis in progress"}
              </span>
            </div>
            <h3
              className={cn(
                "tracking-tight text-foreground line-clamp-2",
                compact
                  ? "text-base font-semibold md:text-lg"
                  : "text-xl font-bold md:text-2xl"
              )}
            >
              {scan.title ?? ""}
            </h3>
          </div>

          {scan.price ? (
            <div className="hidden shrink-0 text-right sm:block">
              <div
                className={cn(
                  "tracking-tight text-foreground tabular-nums",
                  compact ? "text-lg font-semibold" : "text-2xl font-bold"
                )}
              >
                {scan.price}
              </div>
              <div
                className={cn(
                  "uppercase text-muted-foreground",
                  compact
                    ? "text-[9px] font-medium tracking-wide"
                    : "text-[10px] font-bold tracking-widest"
                )}
              >
                DKK
              </div>
            </div>
          ) : null}
        </div>

        {/* Details Grid */}
        {visibleDetails.length > 0 ? (
          <div
            className={cn(
              "grid grid-cols-2 sm:grid-cols-3",
              compact
                ? "mb-4 gap-x-4 gap-y-3"
                : "mb-6 gap-x-6 gap-y-4"
            )}
          >
            {visibleDetails.map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt
                  className={cn(
                    "uppercase text-muted-foreground/70",
                    compact
                      ? "text-[9px] font-medium tracking-wide"
                      : "text-[10px] font-bold tracking-widest"
                  )}
                >
                  {label}
                </dt>
                <dd
                  className={cn(
                    "mt-0.5 truncate text-foreground",
                    compact ? "text-xs font-normal" : "text-sm font-medium"
                  )}
                >
                  {value}
                </dd>
              </div>
            ))}
          </div>
        ) : null}

        {/* Description */}
        {scan.description ? (
          <div
            className={cn(
              "mt-auto border-t border-border/40",
              compact ? "pt-3" : "pt-5"
            )}
          >
            <p
              className={cn(
                "line-clamp-2 text-foreground/70 italic",
                compact ? "text-xs leading-relaxed" : "text-sm leading-relaxed"
              )}
            >
              &ldquo;{scan.description}&rdquo;
            </p>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function LiveRightColumn({
  similar,
  joints,
  status,
  testDemo,
  devMode,
}: {
  similar: SimilarProduct[]
  joints: JointStatus
  status: ScanStatus
  testDemo: boolean
  devMode: boolean
}) {
  const [liveViewTab, setLiveViewTab] = useState<"camera" | "twin">("camera")
  const [livePanelExpanded, setLivePanelExpanded] = useState(true)
  /**
   * After collapse, shell stays open until scale finishes; then we snap max-h to 0.
   * `feedShellOpen = livePanelExpanded || !collapseClipShut` avoids max-height anim fighting transform.
   */
  const [collapseClipShut, setCollapseClipShut] = useState(false)
  const livePanelExpandedRef = useRef(livePanelExpanded)
  livePanelExpandedRef.current = livePanelExpanded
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

  useEffect(() => {
    if (livePanelExpanded) {
      setCollapseClipShut(false)
    }
  }, [livePanelExpanded])

  const feedShellOpen = livePanelExpanded || !collapseClipShut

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

  const showSimilarProductsSection = similar.length > 0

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
        {showSimilarProductsSection ? (
          <div className="min-w-0 space-y-3">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{
                duration: 0.924,
                ease: similarHeadingEase,
              }}
            >
              <PanelHeading
                eyebrow="Market"
                title="Similar products"
                afterTitle={testDemo ? similarHeadingExtraTest : similarHeadingExtra}
              />
            </motion.div>
            <SimilarItems items={similar} />
          </div>
        ) : null}
      </div>

      <div
        ref={overlayRef}
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 z-20 pb-4 sm:pb-5",
          livePanelExpanded &&
            "bg-gradient-to-t from-background/80 via-background/40 to-transparent pt-24"
        )}
      >
        <div className="pointer-events-auto w-full min-w-0 px-4 sm:px-5">
          <Tabs
            value={liveViewTab}
            onValueChange={(v) => setLiveViewTab(v as "camera" | "twin")}
            className={cn(
              "relative",
              !livePanelExpanded && "min-h-11"
            )}
          >
            <div
              className={cn(
                "relative min-w-0 overflow-hidden rounded-xl [container-type:inline-size]",
                feedShellOpen
                  ? "max-h-[min(40vh,100cqw)]"
                  : "max-h-0"
              )}
            >
              {livePanelExpanded && liveViewTab === "twin" ? (
                <div className="absolute top-2 right-2 z-10">
                  <JointHealth status={joints.status} />
                </div>
              ) : null}
              <motion.div
                initial={false}
                animate={{ scale: livePanelExpanded ? 1 : 0 }}
                transition={LIVE_PANEL_TRANSITION}
                onAnimationComplete={() => {
                  if (!livePanelExpandedRef.current) setCollapseClipShut(true)
                }}
                style={{
                  transformOrigin:
                    "calc(100% - 1.5rem) calc(100% - 1.5rem)",
                }}
                className="w-full min-w-0"
              >
                <TabsContent
                  value="camera"
                  className="m-0 mt-0 w-full overflow-hidden rounded-xl bg-black outline-none"
                >
                  {devMode ? (
                    <DevLoopVideoFeed className="h-[min(40vh,100cqw)] w-full min-h-0 bg-black" />
                  ) : (
                    <CameraFeed className="h-[min(40vh,100cqw)] w-full min-h-0 bg-black" />
                  )}
                </TabsContent>
                <TabsContent
                  value="twin"
                  className="m-0 mt-0 w-full overflow-hidden rounded-xl bg-muted/20 outline-none"
                >
                  <URDFViewer
                    url="/urdf/TRLC-DK1-Follower.urdf"
                    jointPositions={joints.positions}
                    className="relative h-[min(40vh,100cqw)] w-full min-h-0"
                  />
                </TabsContent>
              </motion.div>
            </div>

            <div className="pointer-events-auto absolute right-3 bottom-3 z-20 max-w-[calc(100%-1.5rem)]">
              <div className="flex h-9 w-fit max-w-full shrink-0 items-stretch overflow-hidden rounded-full border border-border/60 bg-muted/80 shadow-sm backdrop-blur-md dark:bg-muted/60">
                <TabsList
                  variant="default"
                  className="inline-flex !h-full min-h-0 w-fit min-w-0 shrink-0 items-stretch gap-0 rounded-none border-0 bg-transparent p-0.5 shadow-none"
                >
                  <TabsTrigger
                    value="camera"
                    className="flex h-full min-h-0 shrink-0 items-center justify-center rounded-full px-2.5 py-0 text-xs leading-none after:hidden"
                  >
                    Camera
                  </TabsTrigger>
                  <TabsTrigger
                    value="twin"
                    className="flex h-full min-h-0 shrink-0 items-center justify-center rounded-full px-2.5 py-0 text-xs leading-none after:hidden"
                  >
                    Digital twin
                  </TabsTrigger>
                </TabsList>
                <div
                  className="h-5 w-px shrink-0 self-center bg-border/70"
                  aria-hidden
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="flex h-full min-h-0 w-9 shrink-0 items-center justify-center rounded-none border-0 shadow-none hover:bg-background/60"
                  aria-expanded={livePanelExpanded}
                  aria-label={
                    livePanelExpanded
                      ? "Collapse live view"
                      : "Expand live view"
                  }
                  onClick={() => setLivePanelExpanded((v) => !v)}
                >
                  {livePanelExpanded ? (
                    <ChevronDown className="size-4" aria-hidden />
                  ) : (
                    <ChevronUp className="size-4" aria-hidden />
                  )}
                </Button>
              </div>
            </div>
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
