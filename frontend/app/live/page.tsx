import { LiveTaskPanel } from "@/components/live-task-panel"
import { RobotApiSettings } from "@/components/robot-api-settings"
import { getLiveScan } from "@/lib/scan-data"

export const dynamic = "force-dynamic"
export const revalidate = 0

export default async function LivePage() {
  const live = await getLiveScan()

  if (!live) {
    return (
      <main className="flex flex-1 flex-col">
        <header className="flex items-center justify-between gap-4 border-b px-6 py-3">
          <div>
            <h1 className="text-sm font-semibold">Live view</h1>
            <p className="text-muted-foreground text-xs">
              Watching the robot work in real time.
            </p>
          </div>
          <RobotApiSettings />
        </header>
        <div className="text-muted-foreground flex flex-1 items-center justify-center px-6 text-center text-sm">
          No scans in the database yet — start a scan to see the live view.
        </div>
      </main>
    )
  }

  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center justify-between gap-4 border-b px-6 py-3">
        <div className="min-w-0">
          <h1 className="text-sm font-semibold">Live view</h1>
          <p className="text-muted-foreground text-xs">
            Mock pipeline cycling through a real scan and its comparables.
          </p>
        </div>
        <RobotApiSettings />
      </header>
      <LiveTaskPanel scan={live.scan} similar={live.similar} />
    </main>
  )
}
