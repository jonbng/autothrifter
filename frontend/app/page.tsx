import { ScanCard } from "@/components/scan-card"
import { listScans } from "@/lib/scan-data"
import type { Scan } from "@/lib/scans"

// The overview page should always reflect the latest Supabase state — skip
// Next's data cache so a new scan shows up as soon as you reload.
export const dynamic = "force-dynamic"
export const revalidate = 0

export default async function OverviewPage() {
  const scans = await listScans(60)
  const stats = computeStats(scans)

  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <header className="flex flex-col gap-6 border-b px-6 py-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              Scanned items
            </h1>
            <p className="text-muted-foreground mt-1 text-sm">
              Everything the robot has picked up, photographed, and listed.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-2 text-right sm:grid-cols-4">
            <Stat label="Total" value={stats.total} />
            <Stat label="Listed" value={stats.posted} tone="emerald" />
            <Stat label="In flight" value={stats.inFlight} tone="amber" />
            <Stat label="Failed" value={stats.failed} tone="red" />
          </div>
        </div>
      </header>

      {scans.length === 0 ? (
        <EmptyState />
      ) : (
        <div className="grid grid-cols-2 gap-4 p-6 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
          {scans.map((scan) => (
            <ScanCard key={scan.id} scan={scan} />
          ))}
        </div>
      )}
    </main>
  )
}

function Stat({
  label,
  value,
  tone = "default",
}: {
  label: string
  value: number
  tone?: "default" | "emerald" | "amber" | "red"
}) {
  const toneClass =
    tone === "emerald"
      ? "text-emerald-600 dark:text-emerald-400"
      : tone === "amber"
        ? "text-amber-600 dark:text-amber-400"
        : tone === "red"
          ? "text-red-600 dark:text-red-400"
          : "text-foreground"
  return (
    <div>
      <div className={`text-2xl font-semibold tabular-nums ${toneClass}`}>
        {value}
      </div>
      <div className="text-muted-foreground text-[10px] font-medium tracking-wide uppercase">
        {label}
      </div>
    </div>
  )
}

function EmptyState() {
  return (
    <div className="flex flex-1 items-center justify-center p-10 text-center">
      <div className="max-w-sm">
        <h2 className="text-base font-medium">No scans yet</h2>
        <p className="text-muted-foreground mt-1 text-sm">
          Once the robot starts a pickup, items will show up here with their
          photos, generated titles, and comparables.
        </p>
      </div>
    </div>
  )
}

function computeStats(scans: Scan[]) {
  let posted = 0
  let failed = 0
  let inFlight = 0
  for (const s of scans) {
    if (s.status === "posted") posted++
    else if (s.status === "failed") failed++
    else inFlight++
  }
  return { total: scans.length, posted, failed, inFlight }
}
