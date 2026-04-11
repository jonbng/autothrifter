import { CameraFeed } from "@/components/camera-feed"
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
      <main className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1fr_480px]">
        <div className="min-h-0">
          <URDFViewer url="/urdf/TRLC-DK1-Follower.urdf" />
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
