import { redirect } from "next/navigation"

import { AppHeader } from "@/components/app-header"
import { RobotApiSettings } from "@/components/robot-api-settings"
import { getLiveScan } from "@/lib/scan-data"

export const dynamic = "force-dynamic"
export const revalidate = 0

export default async function LivePage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}) {
  const sp = searchParams ? await searchParams : {}
  const devParam = sp.dev
  const devMode =
    devParam === "true" ||
    devParam === "1" ||
    (Array.isArray(devParam) &&
      (devParam.includes("true") || devParam.includes("1")))
  const devQs = devMode ? "?dev=true" : ""

  const live = await getLiveScan()

  if (!live) {
    return (
      <main className="flex flex-1 flex-col">
        <AppHeader trailing={<RobotApiSettings />} />
        <div className="text-muted-foreground flex flex-1 items-center justify-center px-6 text-center text-sm">
          No scans in the database yet — start a scan to see the live view.
        </div>
      </main>
    )
  }

  redirect(`/live/${live.scan.id}${devQs}`)
}
