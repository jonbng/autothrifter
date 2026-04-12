"use client"

import { useState } from "react"

import { Play, Bot, Image } from "lucide-react"
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"

import { Switch } from "@/components/ui/switch"
import { getRobotApiUrl } from "@/lib/robot-api"
import { useScanSettings } from "@/lib/scan-settings"
import { cn } from "@/lib/utils"

const LINKS = [
  { href: "/", label: "Overview" },
  { href: "/live", label: "Live" },
]

export function AppHeader({ trailing }: { trailing?: React.ReactNode }) {
  const pathname = usePathname()
  const router = useRouter()
  const [starting, setStarting] = useState(false)
  const { skipArm, setSkipArm, useLocalCam, setUseLocalCam } = useScanSettings()

  const handleStartScan = async () => {
    if (starting) return
    const base = getRobotApiUrl()?.replace(/\/$/, "")
    if (!base) return
    setStarting(true)
    try {
      const res = await fetch(`${base}/task/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skip_ai: skipArm, use_local_camera: useLocalCam }),
      })
      if (!res.ok) {
        setStarting(false)
        return
      }
      const data = await res.json()
      if (!data?.scan_id) {
        setStarting(false)
        return
      }
      const qs = useLocalCam ? "?dev=true" : ""
      router.push(`/live/${data.scan_id}${qs}`)
    } catch {
      setStarting(false)
    }
  }

  return (
    <header className="bg-background/95 supports-[backdrop-filter]:bg-background/75 sticky top-0 z-30 flex flex-wrap items-center gap-x-6 gap-y-3 border-b px-4 py-3 backdrop-blur sm:px-6">
      <div className="flex shrink-0 items-center gap-4 sm:gap-6">
        <Link href="/" className="flex items-center gap-2">
          <span className="relative inline-flex h-2 w-2 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-60" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
          </span>
          <span className="text-sm font-semibold tracking-tight">
            Autothrifter
          </span>
          <span className="text-muted-foreground hidden text-[10px] font-medium tracking-wide uppercase sm:inline">
            TRLC-DK1
          </span>
        </Link>
        <nav className="flex items-center gap-1" aria-label="Main">
          {LINKS.map((link) => {
            const active =
              link.href === "/"
                ? pathname === "/"
                : pathname?.startsWith(link.href)
            return (
              <Link
                key={link.href}
                href={link.href}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                  active
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                )}
              >
                {link.label}
              </Link>
            )
          })}
        </nav>
        <button
          onClick={handleStartScan}
          disabled={starting}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-700 disabled:opacity-50"
          )}
        >
          <Play className="h-3 w-3" />
          {starting ? "Starting…" : "Start Scan"}
        </button>
        <label className="flex items-center gap-1.5 cursor-pointer">
          <Bot className={cn("h-3.5 w-3.5", skipArm ? "text-muted-foreground" : "text-emerald-500")} />
          <Switch
            checked={!skipArm}
            onCheckedChange={(checked) => setSkipArm(!checked)}
            className="scale-75"
          />
          <span className="text-muted-foreground text-[10px] font-medium select-none">
            Robot arm
          </span>
        </label>
        <label className="flex items-center gap-1.5 cursor-pointer">
          <Image className={cn("h-3.5 w-3.5", useLocalCam ? "text-emerald-500" : "text-muted-foreground")} />
          <Switch
            checked={useLocalCam}
            onCheckedChange={setUseLocalCam}
            className="scale-75"
          />
          <span className="text-muted-foreground text-[10px] font-medium select-none">
            Local image
          </span>
        </label>
      </div>
      {trailing != null ? (
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-4">
          {trailing}
        </div>
      ) : null}
    </header>
  )
}
