import { cn } from "@/lib/utils"
import {
  STATUS_LABELS,
  type ScanStatus,
} from "@/lib/scans"

type Props = {
  status: ScanStatus
  className?: string
  /** When true, adds a pulsing dot for in-flight statuses. */
  animated?: boolean
}

/**
 * Colored pill summarizing the pipeline status of a scan. Uses a colored dot
 * rather than a fully-colored badge so it reads well against the scan cards.
 */
export function StatusPill({ status, className, animated = false }: Props) {
  const tone = statusTone(status)
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium tracking-wide uppercase",
        tone.container,
        className
      )}
    >
      <span
        className={cn(
          "inline-block h-1.5 w-1.5 rounded-full",
          tone.dot,
          animated && tone.pulse && "animate-pulse"
        )}
      />
      {STATUS_LABELS[status]}
    </span>
  )
}

type Tone = {
  container: string
  dot: string
  pulse: boolean
}

function statusTone(status: ScanStatus): Tone {
  switch (status) {
    case "posted":
    case "ready":
      return {
        container:
          "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
        dot: "bg-emerald-500",
        pulse: false,
      }
    case "failed":
      return {
        container:
          "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300",
        dot: "bg-red-500",
        pulse: false,
      }
    case "created":
    case "image_uploaded":
      return {
        container:
          "border-zinc-400/40 bg-zinc-500/10 text-zinc-600 dark:text-zinc-300",
        dot: "bg-zinc-400",
        pulse: true,
      }
    default:
      // identified, searching_comps, comps_ready, generating_listing, posting
      return {
        container:
          "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
        dot: "bg-amber-500",
        pulse: true,
      }
  }
}
