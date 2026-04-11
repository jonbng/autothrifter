import { cn } from "@/lib/utils"
import {
  PIPELINE_STEPS,
  STATUS_DESCRIPTIONS,
  STATUS_LABELS,
  type ScanStatus,
  statusIndex,
} from "@/lib/scans"

type Props = {
  currentStatus: ScanStatus
  /** Steps the live simulation has ticked through on this pass. */
  completed?: ScanStatus[]
}

/**
 * Vertical stepper that shows the pipeline progression. Rendered in the live
 * view's right sidebar so the operator can tell at a glance what the robot
 * has done, what it's doing, and what's coming next.
 */
export function StepList({ currentStatus, completed }: Props) {
  const currentIdx = statusIndex(currentStatus)
  const doneSet = new Set(completed ?? [])

  return (
    <ol className="flex flex-col">
      {PIPELINE_STEPS.map((status, i) => {
        const isCurrent = status === currentStatus
        const isDone = i < currentIdx || doneSet.has(status)
        const isPending = !isCurrent && !isDone
        const isLast = i === PIPELINE_STEPS.length - 1
        return (
          <li
            key={status}
            className="relative flex gap-3 pb-4 last:pb-0"
            aria-current={isCurrent ? "step" : undefined}
          >
            {/* Connector line between markers */}
            {!isLast && (
              <span
                className={cn(
                  "absolute top-5 left-[7px] h-[calc(100%-12px)] w-px",
                  isDone ? "bg-emerald-500/60" : "bg-border"
                )}
              />
            )}
            <StepMarker
              state={
                isCurrent ? "current" : isDone ? "done" : "pending"
              }
              index={i + 1}
            />
            <div className={cn("min-w-0 flex-1", isPending && "opacity-55")}>
              <div
                className={cn(
                  "text-xs font-medium",
                  isCurrent && "text-foreground",
                  isDone && "text-foreground/80"
                )}
              >
                {STATUS_LABELS[status]}
              </div>
              <div className="text-muted-foreground mt-0.5 text-[11px] leading-snug">
                {STATUS_DESCRIPTIONS[status]}
              </div>
            </div>
          </li>
        )
      })}
    </ol>
  )
}

function StepMarker({
  state,
  index,
}: {
  state: "done" | "current" | "pending"
  index: number
}) {
  if (state === "done") {
    return (
      <span className="relative z-10 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white">
        <svg
          viewBox="0 0 12 12"
          className="h-2.5 w-2.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M2.5 6.5l2.5 2.5 4.5-5" />
        </svg>
      </span>
    )
  }
  if (state === "current") {
    return (
      <span className="relative z-10 flex h-4 w-4 shrink-0 items-center justify-center">
        <span className="absolute inset-0 animate-ping rounded-full bg-amber-500/50" />
        <span className="relative inline-flex h-4 w-4 items-center justify-center rounded-full border-2 border-amber-500 bg-background" />
        <span className="absolute inline-block h-1.5 w-1.5 rounded-full bg-amber-500" />
      </span>
    )
  }
  return (
    <span className="bg-background text-muted-foreground relative z-10 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border text-[9px] font-medium tabular-nums">
      {index}
    </span>
  )
}
