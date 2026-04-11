import { RobotApiSettings } from "@/components/robot-api-settings"
import { URDFViewer } from "@/components/urdf-viewer"

export default function Page() {
  return (
    <div className="flex h-svh flex-col">
      <header className="flex items-center justify-between gap-4 border-b px-6 py-3">
        <div className="flex items-baseline gap-4">
          <h1 className="font-medium">TRLC-DK1-Follower</h1>
          <p className="text-muted-foreground text-xs">
            Drag to orbit · scroll to zoom
          </p>
        </div>
        <RobotApiSettings />
      </header>
      <main className="min-h-0 flex-1">
        <URDFViewer url="/urdf/TRLC-DK1-Follower.urdf" />
      </main>
    </div>
  )
}
