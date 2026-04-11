import type { RefObject } from "react"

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
  /** When set, attached to the active step row for scroll alignment above overlays. */
  currentStepRef?: RefObject<HTMLLIElement | null>
}

/**
 * Vertical stepper that shows the pipeline progression. Rendered in the live
 * view's right sidebar so the operator can tell at a glance what the robot
 * has done, what it's doing, and what's coming next.
 */
export function StepList({ currentStatus, completed, currentStepRef }: Props) {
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
            ref={isCurrent ? currentStepRef : undefined}
            className="relative flex gap-6 pb-8 last:pb-0"
            aria-current={isCurrent ? "step" : undefined}
          >
            {/* Connector line between markers */}
            {!isLast && (
              <span
                className={cn(
                  "absolute top-8 left-[13px] h-[calc(100%-12px)] w-[3px] rounded-full",
                  isDone ? "bg-emerald-500/30" : "bg-border/40"
                )}
              />
            )}
            <StepMarker
              state={
                isCurrent ? "current" : isDone ? "done" : "pending"
              }
              index={i + 1}
            />
            <div className={cn("min-w-0 flex-1 pt-1", isPending && "opacity-40")}>
              <div
                className={cn(
                  "text-base font-bold tracking-tight transition-colors",
                  isCurrent && "text-foreground",
                  isDone && "text-foreground/90",
                  isPending && "text-muted-foreground"
                )}
              >
                {STATUS_LABELS[status]}
              </div>
              <div className="text-muted-foreground mt-1.5 text-sm font-medium leading-relaxed">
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
      <span className="relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white shadow-lg shadow-emerald-500/20">
        <svg
          viewBox="0 0 12 12"
          className="h-4 w-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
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
      <span className="relative z-10 flex h-7 w-7 shrink-0 items-center justify-center">
        <span className="absolute inset-0 animate-ping rounded-full bg-amber-500/30" />
        <span className="relative inline-flex h-7 w-7 items-center justify-center rounded-full border-2 border-amber-500 bg-background shadow-lg shadow-amber-500/10" />
        <span className="absolute inline-block h-2.5 w-2.5 rounded-full bg-amber-500" />
      </span>
    )
  }
  return (
    <span className="bg-background text-muted-foreground relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border-2 border-border/60 text-[10px] font-bold tabular-nums">
      {index}
    </span>
  )
}
