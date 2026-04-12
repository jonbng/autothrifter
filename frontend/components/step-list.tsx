"use client"

import type { RefObject } from "react"
import { useEffect, useState, useSyncExternalStore } from "react"
import { Check } from "lucide-react"
import { AnimatePresence, motion, type Transition } from "motion/react"

import { cn } from "@/lib/utils"
import {
  PIPELINE_STEPS,
  STATUS_DESCRIPTIONS,
  STATUS_LABELS,
  type ScanStatus,
  statusIndex,
} from "@/lib/scans"

/** Duration for the sidebar scroll that keeps the active step above the bottom overlay. */
export const ACTIVE_STEP_SCROLL_DURATION_MS = 1200

/**
 * How long the list keeps showing the previous active step (spinner, etc.) after
 * `currentStatus` advances, so scroll can lead before state morphs.
 */
export const ACTIVE_STEP_VISUAL_DELAY_S = 0.4

type Props = {
  currentStatus: ScanStatus
  /** Steps the live simulation has ticked through on this pass. */
  completed?: ScanStatus[]
  /** When set, attached to the active step row for scroll alignment above overlays. */
  currentStepRef?: RefObject<HTMLLIElement | null>
}

/** Smooth “modern UI” ease — slow end, no snap */
const fluidEase: [number, number, number, number] = [0.16, 1, 0.3, 1]

// Marker morphs — long, soft settle; readable state changes.
const markerSpring: Transition = {
  type: "spring",
  stiffness: 150,
  damping: 26,
  mass: 1.45,
}

// Icon pop-ins — deliberate entrance, still snappy enough to read.
const iconSpring: Transition = {
  type: "spring",
  stiffness: 200,
  damping: 28,
  mass: 1.35,
}

// Line, opacity, typography — give motion room to read.
const expoOut: Transition = {
  duration: 1.42,
  ease: fluidEase,
}

const connectorFill: Transition = {
  duration: 1.72,
  ease: fluidEase,
}

/** Apple-style loader: smooth linear spin + soft luminance breathing on the stroke */
const currentStepSpinnerRotate: Transition = {
  duration: 0.92,
  repeat: Infinity,
  ease: "linear",
}

const currentStepSpinnerGlow: Transition = {
  duration: 1.38,
  repeat: Infinity,
  ease: [0.45, 0, 0.55, 1],
}

function usePrefersReducedMotion() {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia("(prefers-reduced-motion: reduce)")
      mq.addEventListener("change", onChange)
      return () => mq.removeEventListener("change", onChange)
    },
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    () => false
  )
}

/**
 * Vertical stepper that shows the pipeline progression. Rendered in the live
 * view's right sidebar so the operator can tell at a glance what the robot
 * has done, what it's doing, and what's coming next.
 */
export function StepList({ currentStatus, completed, currentStepRef }: Props) {
  const doneSet = new Set(completed ?? [])
  const prefersReducedMotion = usePrefersReducedMotion()
  const [visualStatus, setVisualStatus] = useState(currentStatus)

  useEffect(() => {
    if (prefersReducedMotion) {
      if (currentStatus !== visualStatus) setVisualStatus(currentStatus)
      return
    }
    if (currentStatus === visualStatus) return
    const id = window.setTimeout(
      () => setVisualStatus(currentStatus),
      ACTIVE_STEP_VISUAL_DELAY_S * 1000
    )
    return () => clearTimeout(id)
  }, [currentStatus, prefersReducedMotion, visualStatus])

  const visualIdx = statusIndex(visualStatus)

  return (
    <ol className="flex flex-col">
      {PIPELINE_STEPS.map((status, i) => {
        const isScrollTarget = status === currentStatus
        const isCurrent = status === visualStatus
        const isDone =
          !isCurrent &&
          (i < visualIdx || doneSet.has(status))
        const isPending = !isCurrent && !isDone
        const isLast = i === PIPELINE_STEPS.length - 1

        return (
          <li
            key={status}
            ref={isScrollTarget ? currentStepRef : undefined}
            className="relative flex gap-6 pb-10 last:pb-0"
            aria-current={isScrollTarget ? "step" : undefined}
          >
            {/* Connector line between markers. The track is always visible;
                the emerald fill scales from top→bottom when the step is done. */}
            {!isLast && (
              <span className="absolute top-[18px] left-[17px] h-full w-[2px] overflow-hidden rounded-full bg-border/40">
                <motion.span
                  className="block h-full w-full origin-top rounded-full bg-emerald-500/60"
                  initial={false}
                  animate={{ scaleY: isDone ? 1 : 0 }}
                  transition={connectorFill}
                />
              </span>
            )}

            <StepMarker
              state={isCurrent ? "current" : isDone ? "done" : "pending"}
              index={i + 1}
              prefersReducedMotion={prefersReducedMotion}
            />

            <motion.div
              className="min-w-0 flex-1 pt-1.5"
              animate={{
                opacity: isPending ? 0.4 : 1,
                y: isPending ? 3 : 0,
              }}
              transition={expoOut}
            >
              <motion.div
                className={cn(
                  "text-[16px] tracking-tight",
                  isCurrent && "text-foreground",
                  isDone && "text-foreground/90",
                  isPending && "text-muted-foreground"
                )}
                animate={{
                  letterSpacing: isCurrent ? "-0.01em" : "0em",
                  fontWeight: isCurrent ? 600 : 500,
                }}
                transition={expoOut}
              >
                {STATUS_LABELS[status]}
              </motion.div>
              <div className="mt-1.5 max-w-md text-[14px] leading-relaxed font-normal text-muted-foreground/70">
                {STATUS_DESCRIPTIONS[status]}
              </div>
            </motion.div>
          </li>
        )
      })}
    </ol>
  )
}

function StepMarker({
  state,
  index,
  prefersReducedMotion,
}: {
  state: "done" | "current" | "pending"
  index: number
  prefersReducedMotion: boolean
}) {
  const isCurrent = state === "current"
  const isDone = state === "done"

  return (
    <motion.div
      className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-[2px] ring-[5px] ring-background"
      animate={{
        backgroundColor: isDone
          ? "rgb(16 185 129)" // emerald-500
          : isCurrent
            ? "rgb(37 99 235)" // blue-600
            : "var(--background)",
        borderColor: isDone
          ? "rgb(16 185 129)"
          : isCurrent
            ? "rgb(37 99 235)"
            : "rgb(148 163 184 / 0.45)", // slate-400/45 — matches border/60 token
        boxShadow: isCurrent
          ? "0 10px 24px -10px rgb(37 99 235 / 0.55), 0 0 0 0 rgb(37 99 235 / 0)"
          : isDone
            ? "0 6px 14px -8px rgb(16 185 129 / 0.45)"
            : "0 0 0 0 rgb(0 0 0 / 0)",
        scale: isCurrent ? 1.06 : 1,
      }}
      transition={markerSpring}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        {isDone ? (
          <motion.div
            key="check"
            initial={{ scale: 0.35, rotate: -28, opacity: 0 }}
            animate={{ scale: 1, rotate: 0, opacity: 1 }}
            exit={{
              scale: 0.75,
              opacity: 0,
              transition: { duration: 0.5, ease: fluidEase },
            }}
            transition={iconSpring}
            className="relative flex items-center justify-center text-white"
          >
            <Check className="h-5 w-5 stroke-[2.75]" />
          </motion.div>
        ) : isCurrent ? (
          <motion.div
            key="current"
            initial={{ opacity: 0, scale: 0.88 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{
              opacity: 0,
              scale: 0.92,
              transition: { duration: 0.48, ease: fluidEase },
            }}
            transition={iconSpring}
            aria-hidden
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
          >
            {prefersReducedMotion ? (
              <span
                className="size-1.5 rounded-full bg-white/90"
                style={{ boxShadow: "0 0 0 2px rgb(255 255 255 / 0.35)" }}
              />
            ) : (
              <motion.svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                className="text-white"
                animate={{ rotate: 360 }}
                transition={currentStepSpinnerRotate}
              >
                <motion.circle
                  cx="12"
                  cy="12"
                  r="8.25"
                  stroke="currentColor"
                  strokeWidth="2.35"
                  strokeLinecap="round"
                  strokeDasharray="12.5 39"
                  animate={{ opacity: [0.38, 1, 0.38] }}
                  transition={currentStepSpinnerGlow}
                />
              </motion.svg>
            )}
          </motion.div>
        ) : (
          <motion.span
            key="num"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{
              opacity: 0,
              y: -3,
              transition: { duration: 0.55, ease: fluidEase },
            }}
            transition={{
              duration: 0.72,
              ease: fluidEase,
            }}
            className="relative text-[11px] font-semibold tabular-nums text-muted-foreground/60"
          >
            {index}
          </motion.span>
        )}
      </AnimatePresence>
    </motion.div>
  )
}
