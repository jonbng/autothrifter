"use client"

import { CameraFeed } from "@/components/camera-feed"
import { SimilarItems } from "@/components/similar-items"
import { StatusPill } from "@/components/status-pill"
import { StepList } from "@/components/step-list"
import { URDFViewer } from "@/components/urdf-viewer"
import { useRobotJoints } from "@/lib/robot-api"
import {
  CONDITION_LABELS,
  PIPELINE_STEPS,
  STATUS_DESCRIPTIONS,
  STATUS_LABELS,
  type Scan,
  type SimilarProduct,
} from "@/lib/scans"
import { cn } from "@/lib/utils"

type Props = {
  scan: Scan
  similar: SimilarProduct[]
}

export function LiveTaskPanel({ scan, similar }: Props) {
  // The pipeline is pinned to the very first step until the real backend
  // drives it. No mock cycling — the operator should see the robot waiting
  // to begin, not a fake animation.
  const status = "created"
  const stepIdx = PIPELINE_STEPS.indexOf(status)

  const joints = useRobotJoints()

  const condition =
    scan.condition != null ? CONDITION_LABELS[scan.condition] : null
  const itemBlurb = [scan.brand, scan.size, condition]
    .filter((x): x is string => Boolean(x))
    .join(" · ")

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_420px]">
      {/* ---------------- Camera + URDF column ---------------- */}
      <section className="relative flex min-h-0 flex-col border-r">
        <div className="flex items-center justify-between gap-4 border-b px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="min-w-0">
              <div className="text-muted-foreground text-[10px] font-medium tracking-wider uppercase">
                Task&nbsp;
                <span className="font-mono">{scan.id.slice(0, 8)}</span>
              </div>
              <h2 className="truncate text-sm font-semibold">
                {scan.title ?? "Identifying item…"}
              </h2>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <JointHealth status={joints.status} />
            <StatusPill status={status} animated />
          </div>
        </div>

        <div className="relative flex min-h-0 flex-1 bg-black">
          <CameraFeed className="absolute inset-0 text-white" />

          {/* Subtle vignette so the chyron and URDF card stay readable */}
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/40 via-transparent to-black/30" />

          {/* Corner URDF mini viewer */}
          <div className="bg-background/90 ring-border/60 absolute right-4 bottom-4 h-48 w-64 overflow-hidden rounded-lg shadow-xl ring-1 backdrop-blur-sm">
            <div className="flex items-center justify-between px-2 py-1 text-[9px] font-medium tracking-wider uppercase">
              <span className="text-muted-foreground">Joint telemetry</span>
              <span
                className={cn(
                  "flex items-center gap-1",
                  joints.status === "live"
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-muted-foreground"
                )}
              >
                <span
                  className={cn(
                    "inline-block h-1 w-1 rounded-full",
                    joints.status === "live"
                      ? "animate-pulse bg-emerald-500"
                      : "bg-zinc-400"
                  )}
                />
                {joints.status}
              </span>
            </div>
            <div className="relative h-[calc(100%-1.25rem)]">
              <URDFViewer
                url="/urdf/TRLC-DK1-Follower.urdf"
                jointPositions={joints.positions}
              />
            </div>
          </div>

          {/* Current step overlay — sits top-left like broadcast chyron */}
          <div className="absolute top-4 left-4 flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <span className="flex h-2 w-2">
                <span className="absolute inline-flex h-2 w-2 animate-ping rounded-full bg-red-500 opacity-70" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-red-500" />
              </span>
              <span className="text-[10px] font-semibold tracking-[0.15em] text-white uppercase">
                LIVE
              </span>
            </div>
            <div className="max-w-sm rounded-md bg-black/60 px-3 py-2 text-white backdrop-blur-sm">
              <div className="text-[10px] font-medium tracking-wider text-white/60 uppercase">
                Step {stepIdx + 1} of {PIPELINE_STEPS.length}
              </div>
              <div className="mt-0.5 text-sm font-semibold">
                {STATUS_LABELS[status]}
              </div>
              <div className="text-[11px] leading-snug text-white/75">
                {STATUS_DESCRIPTIONS[status]}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ---------------- Sidebar column ---------------- */}
      <aside className="flex min-h-0 flex-col overflow-y-auto">
        <div className="flex flex-col gap-2 border-b px-5 py-4">
          <h3 className="text-muted-foreground text-[10px] font-medium tracking-wider uppercase">
            Current item
          </h3>
          <div className="flex gap-3">
            {scan.photos?.[0] ? (
              <img
                src={scan.photos[0]}
                alt={scan.title ?? "Scanned item"}
                className="ring-border/60 h-20 w-16 flex-none rounded-md object-cover ring-1"
              />
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold">
                {scan.title ?? "Identifying…"}
              </div>
              {itemBlurb && (
                <div className="text-muted-foreground mt-0.5 truncate text-xs">
                  {itemBlurb}
                </div>
              )}
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-base font-bold tabular-nums">
                  {scan.price ?? "—"}
                </span>
                {scan.price && (
                  <span className="text-muted-foreground text-[10px] font-medium">
                    DKK
                  </span>
                )}
              </div>
            </div>
          </div>
          {scan.description && (
            <p className="text-muted-foreground line-clamp-3 text-[11px] leading-snug">
              {scan.description}
            </p>
          )}
        </div>

        <div className="flex flex-col gap-3 border-b px-5 py-4">
          <h3 className="text-muted-foreground text-[10px] font-medium tracking-wider uppercase">
            Pipeline
          </h3>
          <StepList currentStatus={status} />
        </div>

        <div className="flex flex-col gap-3 px-5 py-4">
          <h3 className="text-muted-foreground text-[10px] font-medium tracking-wider uppercase">
            Discovered comparables
          </h3>
          <SimilarItems items={similar} />
        </div>
      </aside>
    </div>
  )
}

function JointHealth({
  status,
}: {
  status: "idle" | "connecting" | "live" | "error"
}) {
  const dot =
    status === "live"
      ? "bg-emerald-500 animate-pulse"
      : status === "connecting"
        ? "bg-amber-500 animate-pulse"
        : status === "error"
          ? "bg-red-500"
          : "bg-zinc-400"
  const label =
    status === "live"
      ? "joints live"
      : status === "connecting"
        ? "connecting"
        : status === "error"
          ? "joints error"
          : "joints idle"
  return (
    <span className="border-border flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium tracking-wide uppercase">
      <span className={`inline-block h-1.5 w-1.5 rounded-full ${dot}`} />
      {label}
    </span>
  )
}
