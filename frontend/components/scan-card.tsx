import Link from "next/link"

import { Card, CardContent, CardFooter } from "@/components/ui/card"
import { StatusPill } from "@/components/status-pill"
import {
  CONDITION_LABELS,
  formatRelativeTime,
  type Scan,
} from "@/lib/scans"

type Props = {
  scan: Scan
}

/**
 * Renders a single scanned item as a photo-first card for the overview grid.
 *
 * Photos are served as public URLs from Supabase storage — we use a plain
 * <img> so we don't have to allowlist the remote host in next.config.
 */
export function ScanCard({ scan }: Props) {
  const photo = scan.photos?.[0]
  const condition =
    scan.condition != null ? CONDITION_LABELS[scan.condition] : null
  const pieces = [scan.brand, scan.size, condition]
    .filter((x): x is string => Boolean(x))
    .join(" · ")

  return (
    <Link
      href={`/live/${scan.id}`}
      className="focus-visible:ring-ring block h-full rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
    >
      <Card size="sm" className="h-full overflow-hidden transition-opacity hover:opacity-[0.97]">
      {/* Card component auto-rounds the top corners of the first img child. */}
      {photo ? (
        <img
          src={photo}
          alt={scan.title ?? "Scanned item"}
          className="aspect-[4/5] w-full object-cover"
        />
      ) : (
        <div className="bg-muted text-muted-foreground flex aspect-[4/5] w-full items-center justify-center text-[10px] uppercase tracking-wide">
          No photo
        </div>
      )}
      <CardContent className="flex flex-col gap-1.5">
        <div className="flex items-start justify-between gap-2">
          <h3 className="line-clamp-2 text-sm leading-snug font-medium">
            {scan.title ?? "Awaiting identification"}
          </h3>
        </div>
        <p className="text-muted-foreground truncate text-xs">
          {pieces || scan.category || "Pending details"}
        </p>
      </CardContent>
      <CardFooter className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-1">
          {scan.price ? (
            <>
              <span className="text-sm font-semibold tabular-nums">
                {scan.price}
              </span>
              <span className="text-muted-foreground text-[10px] font-medium">
                DKK
              </span>
            </>
          ) : (
            <span className="text-muted-foreground text-xs">No price</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground text-[10px] tabular-nums">
            {formatRelativeTime(scan.created_at)}
          </span>
          <StatusPill status={scan.status} />
        </div>
      </CardFooter>
    </Card>
    </Link>
  )
}
