"use client"

import { motion } from "motion/react"

import { formatPrice, type SimilarProduct } from "@/lib/scans"
import { cn } from "@/lib/utils"

const fluidEase: [number, number, number, number] = [0.16, 1, 0.3, 1]

/** Begins after the section heading fade leads (see live-task-panel). */
const ITEMS_ENTER_AFTER_HEADING_S = 0.616
const ITEM_STAGGER_S = 0.121

type Props = {
  items: SimilarProduct[]
  className?: string
}

/** Compact grid of comparable listings discovered for the current scan. */
export function SimilarItems({ items, className }: Props) {
  if (items.length === 0) return null
  return (
    <div
      className={cn("-mx-4 min-w-0 sm:-mx-5", className)}
    >
      <div className="scrollbar-hide overflow-x-auto overscroll-x-contain px-4 pb-2 sm:px-5">
        <div className="grid grid-flow-col grid-rows-1 gap-x-3 [grid-auto-columns:6.25rem] sm:[grid-auto-columns:7rem]">
          {items.map((item, index) => (
            <SimilarItemCard key={item.id} item={item} index={index} />
          ))}
        </div>
      </div>
    </div>
  )
}

function SimilarItemCard({
  item,
  index,
}: {
  item: SimilarProduct
  index: number
}) {
  return (
    <motion.a
      href={item.url}
      target="_blank"
      rel="noreferrer"
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{
        duration: 0.968,
        ease: fluidEase,
        delay: ITEMS_ENTER_AFTER_HEADING_S + index * ITEM_STAGGER_S,
      }}
      className="group relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <div className="relative aspect-[4/5] w-full shrink-0 overflow-hidden rounded-lg bg-muted">
        {item.image_url ? (
          <img
            src={item.image_url}
            alt={item.title}
            className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-110"
          />
        ) : (
          <div className="bg-muted h-full w-full" />
        )}
        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/20 to-transparent p-2 opacity-0 transition-opacity group-hover:opacity-100">
          <span className="text-[9px] font-bold tracking-wider text-white uppercase">
            View Listing
          </span>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-1 pt-2">
        <div className="flex items-baseline justify-between gap-1">
          <span className="text-foreground text-sm font-extrabold tracking-tight">
            {formatPrice(item.price_amount, item.price_currency)}
          </span>
        </div>
        {item.brand && (
          <span className="text-muted-foreground line-clamp-1 text-[10px] font-bold uppercase tracking-tight">
            {item.brand}
          </span>
        )}
        <span className="text-muted-foreground line-clamp-1 text-[10px] font-medium italic opacity-70">
          {item.condition ?? item.size ?? "—"}
        </span>
      </div>
    </motion.a>
  )
}
