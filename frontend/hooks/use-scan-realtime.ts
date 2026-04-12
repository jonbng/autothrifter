"use client"

import { useEffect, useRef, useState } from "react"
import type { RealtimeChannel } from "@supabase/supabase-js"

import { getSupabaseBrowser } from "@/lib/supabase-browser"
import { isTerminal, type Scan, type SimilarProduct } from "@/lib/scans"

type UseScanRealtimeResult = {
  scan: Scan
  similar: SimilarProduct[]
}

/**
 * Subscribe to realtime updates for a scan and its similar products.
 *
 * Accepts SSR-fetched initial values and patches them as postgres_changes
 * arrive. Automatically unsubscribes when the scan reaches a terminal
 * state (posted / failed) or on unmount.
 */
export function useScanRealtime(
  initialScan: Scan,
  initialSimilar: SimilarProduct[]
): UseScanRealtimeResult {
  const [scan, setScan] = useState<Scan>(initialScan)
  const [similar, setSimilar] = useState<SimilarProduct[]>(initialSimilar)
  const channelRef = useRef<RealtimeChannel | null>(null)

  const scanId = initialScan.id

  useEffect(() => {
    // If already terminal from SSR, don't subscribe.
    if (isTerminal(initialScan.status)) return

    const supabase = getSupabaseBrowser()

    const channel = supabase
      .channel(`scan-${scanId}`)
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "scans",
          filter: `id=eq.${scanId}`,
        },
        (payload) => {
          setScan(payload.new as Scan)
        }
      )
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "similar_products",
          filter: `scan_id=eq.${scanId}`,
        },
        (payload) => {
          const product = payload.new as SimilarProduct
          setSimilar((prev) => {
            if (prev.some((p) => p.id === product.id)) return prev
            return [...prev, product].sort((a, b) => a.position - b.position)
          })
        }
      )
      .subscribe()

    channelRef.current = channel

    return () => {
      supabase.removeChannel(channel)
      channelRef.current = null
    }
  }, [scanId, initialScan.status])

  // Tear down when scan reaches terminal state.
  useEffect(() => {
    if (isTerminal(scan.status) && channelRef.current) {
      const supabase = getSupabaseBrowser()
      supabase.removeChannel(channelRef.current)
      channelRef.current = null
    }
  }, [scan.status])

  return { scan, similar }
}
