"use client"

import { CameraFeed } from "@/components/camera-feed"
import { RobotApiSettings } from "@/components/robot-api-settings"
import { URDFViewer } from "@/components/urdf-viewer"
import { useRobotJoints } from "@/lib/robot-api"

export default function Page() {
  const joints = useRobotJoints()

  return (
    <div className="flex h-svh flex-col">
      <header className="flex items-center justify-between gap-4 border-b px-6 py-3">
        <div className="flex items-baseline gap-4">
          <h1 className="font-medium">TRLC-DK1-Follower</h1>
          <p className="text-muted-foreground text-xs">
            Drag to orbit · scroll to zoom
          </p>
        </div>
        <div className="flex items-center gap-3">
          <JointStatusPill status={joints.status} error={joints.error} />
          <RobotApiSettings />
        </div>
      </header>
      <main className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1fr_480px]">
        <div className="relative min-h-0">
          <URDFViewer
            url="/urdf/TRLC-DK1-Follower.urdf"
            jointPositions={joints.positions}
          />
          <JointReadout positions={joints.positions} status={joints.status} />
        </div>
        <div className="flex min-h-0 flex-col border-t lg:border-t-0 lg:border-l">
          <div className="flex items-center justify-between border-b px-4 py-2">
            <h2 className="text-sm font-medium">Camera</h2>
            <p className="text-muted-foreground text-[10px] tracking-wide uppercase">
              /camera/stream
            </p>
          </div>
          <CameraFeed className="flex-1" />
        </div>
      </main>
    </div>
  )
}

function JointStatusPill({
  status,
  error,
}: {
  status: "idle" | "connecting" | "live" | "error"
  error: string | null
}) {
  const label =
    status === "live"
      ? "joints live"
      : status === "connecting"
        ? "connecting…"
        : status === "error"
          ? "joints error"
          : "joints idle"
  const dotClass =
    status === "live"
      ? "bg-emerald-500 animate-pulse"
      : status === "connecting"
        ? "bg-amber-500 animate-pulse"
        : status === "error"
          ? "bg-red-500"
          : "bg-zinc-400"
  return (
    <div
      className="border-border flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium tracking-wide uppercase"
      title={error ?? undefined}
    >
      <span className={`inline-block h-1.5 w-1.5 rounded-full ${dotClass}`} />
      {label}
    </div>
  )
}

function JointReadout({
  positions,
  status,
}: {
  positions: Record<string, number>
  status: "idle" | "connecting" | "live" | "error"
}) {
  const entries = Object.entries(positions)
  if (status === "idle" || entries.length === 0) return null
  return (
    <div className="pointer-events-none absolute bottom-3 left-3 rounded-md border border-black/10 bg-white/80 px-3 py-2 font-mono text-[10px] leading-tight text-zinc-700 shadow-sm backdrop-blur-sm dark:border-white/10 dark:bg-zinc-900/70 dark:text-zinc-200">
      {entries.map(([name, value]) => (
        <div key={name} className="flex justify-between gap-3">
          <span>{name}</span>
          <span className="tabular-nums">{value.toFixed(3)}</span>
        </div>
      ))}
    </div>
  )
}
