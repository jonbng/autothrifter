import { formatPrice, type SimilarProduct } from "@/lib/scans"
import { cn } from "@/lib/utils"

type Props = {
  items: SimilarProduct[]
  className?: string
}

/** Compact grid of comparable listings discovered for the current scan. */
export function SimilarItems({ items, className }: Props) {
  if (items.length === 0) {
    return (
      <div className={cn("text-muted-foreground text-xs", className)}>
        Comparables will appear here once the robot starts searching.
      </div>
    )
  }
  const avg = averagePrice(items)
  return (
    <div className={cn("flex flex-col gap-3", className)}>
      <div className="flex items-baseline justify-between text-[11px]">
        <span className="text-muted-foreground uppercase tracking-wide">
          {items.length} comparables
        </span>
        {avg != null && (
          <span className="text-muted-foreground tabular-nums">
            avg&nbsp;
            <span className="text-foreground font-medium">
              {avg.toFixed(0)} DKK
            </span>
          </span>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        {items.map((item) => (
          <SimilarItemCard key={item.id} item={item} />
        ))}
      </div>
    </div>
  )
}

function SimilarItemCard({ item }: { item: SimilarProduct }) {
  return (
    <a
      href={item.url}
      target="_blank"
      rel="noreferrer"
      className="group ring-border/60 hover:ring-foreground/30 flex flex-col overflow-hidden rounded-md ring-1 transition-all"
    >
      {item.image_url ? (
        <img
          src={item.image_url}
          alt={item.title}
          className="aspect-[3/4] w-full object-cover transition-transform group-hover:scale-[1.03]"
        />
      ) : (
        <div className="bg-muted aspect-[3/4] w-full" />
      )}
      <div className="flex flex-col gap-0.5 p-2">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-xs font-semibold tabular-nums">
            {formatPrice(item.price_amount, item.price_currency)}
          </span>
          {item.brand && (
            <span className="text-muted-foreground truncate text-[10px]">
              {item.brand}
            </span>
          )}
        </div>
        <span className="text-muted-foreground line-clamp-1 text-[10px]">
          {item.condition ?? item.size ?? "—"}
        </span>
      </div>
    </a>
  )
}

function averagePrice(items: SimilarProduct[]): number | null {
  const nums = items
    .map((i) =>
      typeof i.price_amount === "string"
        ? Number(i.price_amount)
        : i.price_amount
    )
    .filter((n): n is number => typeof n === "number" && Number.isFinite(n))
  if (nums.length === 0) return null
  return nums.reduce((a, b) => a + b, 0) / nums.length
}
