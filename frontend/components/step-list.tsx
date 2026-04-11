import type { RefObject } from "react"
import { Check, Loader2 } from "lucide-react"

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
            className="relative flex gap-6 pb-10 last:pb-0"
            aria-current={isCurrent ? "step" : undefined}
          >
            {/* Connector line between markers */}
            {!isLast && (
              <span
                className={cn(
                  "absolute top-[18px] left-[17px] h-full w-[2px] rounded-full transition-colors duration-700",
                  isDone ? "bg-emerald-500/30" : "bg-border/40"
                )}
              />
            )}

            <StepMarker
              state={isCurrent ? "current" : isDone ? "done" : "pending"}
              index={i + 1}
            />

            <div className={cn("min-w-0 flex-1 pt-1.5 transition-all duration-500", isPending && "opacity-40")}>
              <div
                className={cn(
                  "text-[16px] font-medium tracking-tight transition-colors duration-500",
                  isCurrent && "text-foreground font-semibold",
                  isDone && "text-foreground/90",
                  isPending && "text-muted-foreground"
                )}
              >
                {STATUS_LABELS[status]}
              </div>
              <div className="mt-1.5 text-[14px] leading-relaxed font-normal text-muted-foreground/70 max-w-md">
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
      <div className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white shadow-sm ring-[5px] ring-background transition-all duration-500">
        <Check className="h-5 w-5 stroke-[2.5]" />
      </div>
    )
  }

  if (state === "current") {
    return (
      <div className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-blue-600 text-white shadow-md shadow-blue-500/20 ring-[5px] ring-background transition-all duration-500">
        <div className="absolute inset-0 animate-pulse rounded-full bg-blue-600/20" />
        <div className="h-2.5 w-2.5 rounded-full bg-white shadow-sm" />
      </div>
    )
  }

  return (
    <div className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-[2px] border-border/60 bg-background ring-[5px] ring-background text-[11px] font-semibold tabular-nums text-muted-foreground/50 transition-all duration-500">
      {index}
    </div>
  )
}


