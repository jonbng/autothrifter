import { notFound } from "next/navigation"

import { AppHeader } from "@/components/app-header"
import { LiveTaskPanel } from "@/components/live-task-panel"
import { RobotApiSettings } from "@/components/robot-api-settings"
import { getScanWithSimilarById } from "@/lib/scan-data"

export const dynamic = "force-dynamic"
export const revalidate = 0

export default async function LiveByIdPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}) {
  const { id } = await params
  const sp = searchParams ? await searchParams : {}
  const testParam = sp.test
  const testDemo =
    testParam === "true" ||
    testParam === "1" ||
    (Array.isArray(testParam) &&
      (testParam.includes("true") || testParam.includes("1")))

  const devParam = sp.dev
  const devMode =
    devParam === "true" ||
    devParam === "1" ||
    (Array.isArray(devParam) &&
      (devParam.includes("true") || devParam.includes("1")))

  const live = await getScanWithSimilarById(id)

  if (!live) {
    notFound()
  }

  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <AppHeader trailing={<RobotApiSettings />} />
      <LiveTaskPanel
        scan={live.scan}
        similar={live.similar}
        testDemo={testDemo}
        devMode={devMode}
      />
    </main>
  )
}
