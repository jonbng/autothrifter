"use client"

import { useState } from "react"

import { Play } from "lucide-react"
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"

import { getRobotApiUrl } from "@/lib/robot-api"
import { cn } from "@/lib/utils"

const LINKS = [
  { href: "/", label: "Overview" },
  { href: "/live", label: "Live" },
]

export function AppHeader({ trailing }: { trailing?: React.ReactNode }) {
  const pathname = usePathname()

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
      </div>
      {trailing != null ? (
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-4">
          {trailing}
        </div>
      ) : null}
    </header>
  )
}
