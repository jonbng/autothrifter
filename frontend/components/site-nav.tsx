"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"

import { cn } from "@/lib/utils"

const LINKS = [
  { href: "/", label: "Overview" },
  { href: "/live", label: "Live" },
]

export function SiteNav() {
  const pathname = usePathname()

  return (
    <nav className="bg-background/95 supports-[backdrop-filter]:bg-background/75 sticky top-0 z-30 flex h-12 items-center justify-between gap-4 border-b px-6 backdrop-blur">
      <div className="flex items-center gap-6">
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
        <div className="flex items-center gap-1">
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
        </div>
      </div>
      <div className="text-muted-foreground hidden text-[10px] font-mono tracking-wider uppercase md:block">
        autonomous thrift pipeline
      </div>
    </nav>
  )
}
