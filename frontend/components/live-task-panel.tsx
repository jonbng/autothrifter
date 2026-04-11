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
import { StepList } from "@/components/step-list"
import { Card, CardContent } from "@/components/ui/card"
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

function scrollActiveStepAboveOverlay(
  scrollEl: HTMLElement,
  stepEl: HTMLElement,
  overlapPx: number,
  opts: { smooth: boolean }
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

  scrollEl.scrollTo({
    top: nextTop,
    behavior: opts.smooth ? "smooth" : "instant",
  })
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
      <section className="flex min-h-0 min-w-0 w-full shrink-0 flex-1 flex-col bg-muted/25 lg:w-[var(--live-left-pct)] lg:min-w-[22%] lg:max-w-[78%] lg:flex-none">
        <LiveLeftColumn scan={scan} status={status} testDemo={testDemo} />
      </section>

      <div
        role="separator"
        aria-orientation="vertical"
        aria-valuemin={LEFT_MIN_PCT}
        aria-valuemax={LEFT_MAX_PCT}
        aria-valuenow={Math.round(leftPct)}
        tabIndex={0}
        className="group relative hidden w-2 shrink-0 cursor-col-resize touch-none select-none lg:block"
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
      >
        <div className="bg-border group-hover:bg-primary/50 absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors" />
      </div>

      <aside className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto divide-y divide-border/60 bg-background">
        <LiveRightColumn similar={similar} joints={joints} />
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

    scrollActiveStepAboveOverlay(scrollEl, stepEl, bottomReservePx, {
      smooth,
    })
    didMountScrollRef.current = true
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
        <div className="pointer-events-auto px-4 sm:px-6">
          <ProductCard scan={scan} />
        </div>
      </div>
    </div>
  )
}

function ProductCard({ scan }: { scan: Scan }) {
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
    <Card className="overflow-hidden rounded-xl border border-border/60 bg-background shadow-md">
      <CardContent className="p-0">
        <div className="flex flex-col sm:flex-row">
          {/* Image Section */}
          <div className="relative aspect-[4/5] w-full sm:aspect-square sm:w-48 shrink-0 overflow-hidden bg-muted/30">
            {scan.photos?.[0] ? (
              <img
                src={scan.photos[0]}
                alt={scan.title ?? "Scanned item"}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center">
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
            {scan.price && (
              <div className="absolute bottom-3 right-3 sm:hidden">
                <div className="rounded-md bg-background/95 px-2.5 py-1 shadow-sm backdrop-blur-md">
                  <span className="text-sm font-medium text-foreground">
                    {scan.price} DKK
                  </span>
                </div>
              </div>
            )}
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
                <h3 className="text-lg font-semibold tracking-tight text-foreground line-clamp-2">
                  {scan.title ?? "Identifying item…"}
                </h3>
              </div>
              
              {scan.price && (
                <div className="hidden shrink-0 text-right sm:block">
                  <div className="text-xl font-semibold tracking-tight text-foreground">
                    {scan.price}
                  </div>
                  <div className="text-xs text-muted-foreground">DKK</div>
                </div>
              )}
            </div>

            {/* Clean Details Grid */}
            {visibleDetails.length > 0 && (
              <div className="mb-4 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
                {visibleDetails.map(([label, value]) => (
                  <div key={label} className="min-w-0">
                    <dt className="text-[11px] font-medium text-muted-foreground">
                      {label}
                    </dt>
                    <dd className="truncate text-sm text-foreground">
                      {value}
                    </dd>
                  </div>
                ))}
              </div>
            )}

            {/* Description */}
            {scan.description && (
              <div className="mt-auto border-t border-border/50 pt-4">
                <p className="line-clamp-2 text-sm text-foreground/80">
                  {scan.description}
                </p>
              </div>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  )
}


function LiveRightColumn({
  similar,
  joints,
}: {
  similar: SimilarProduct[]
  joints: JointStatus
}) {
  return (
    <>
      <div className="space-y-3 px-4 py-4 sm:px-5 sm:py-5">
        <PanelHeading
          eyebrow="Market"
          title="Similar products"
          afterTitle={
            similar.length > 0 ? (
              <span className="text-muted-foreground rounded-md border border-border/60 bg-muted/50 px-2 py-0.5 text-[11px] font-medium tabular-nums">
                {similar.length}{" "}
                {similar.length === 1 ? "match" : "matches"}
              </span>
            ) : null
          }
        />
        <SimilarItems items={similar} />
      </div>

      <div className="space-y-3 px-4 py-4 sm:px-5 sm:py-5">
        <PanelHeading eyebrow="Vision" title="Live camera" />
        <div className="overflow-hidden rounded-xl border border-border/60 bg-black">
          <CameraFeed className="aspect-video w-full object-cover" />
        </div>
      </div>

      <div className="space-y-3 px-4 py-4 sm:px-5 sm:py-5">
        <PanelHeading
          eyebrow="Kinematics"
          title="Digital twin"
          trailing={<JointHealth status={joints.status} />}
        />
        <div className="relative h-[min(480px,55vh)] w-full overflow-hidden rounded-xl border border-border/50 bg-muted/20">
          <URDFViewer
            url="/urdf/TRLC-DK1-Follower.urdf"
            jointPositions={joints.positions}
          />
        </div>
      </div>
    </>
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
