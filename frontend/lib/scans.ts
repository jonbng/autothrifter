// Types and metadata for the scan pipeline. Kept free of "server-only" so
// both server components (fetching from Supabase) and client components
// (rendering the live view) can import it.

export type ScanStatus =
  | "created"
  | "image_uploaded"
  | "identified"
  | "searching_comps"
  | "comps_ready"
  | "generating_listing"
  | "ready"
  | "posting"
  | "posted"
  | "failed"

export type Scan = {
  id: string
  status: ScanStatus
  error_message: string | null
  photos: string[]
  search_query: string | null
  title: string | null
  description: string | null
  price: string | null
  category: string | null
  condition: number | null
  color: string | null
  brand: string | null
  size: string | null
  material: string | null
  package_size: string | null
  model: string | null
  created_at: string
  updated_at: string
}

export type SimilarProduct = {
  id: string
  scan_id: string
  position: number
  title: string
  brand: string | null
  condition: string | null
  size: string | null
  price_raw: string
  price_amount: number | string | null
  price_currency: string | null
  url: string
  image_url: string | null
  fetched_at: string
}

/**
 * The happy-path progression the robot walks every scan through. `failed`
 * is not part of the stepper — we render it inline as an error state.
 */
export const PIPELINE_STEPS: ScanStatus[] = [
  "created",
  "image_uploaded",
  "identified",
  "searching_comps",
  "comps_ready",
  "generating_listing",
  "ready",
  "posting",
  "posted",
]

export const STATUS_LABELS: Record<ScanStatus, string> = {
  created: "Task created",
  image_uploaded: "Photo captured",
  identified: "Item identified",
  searching_comps: "Searching comparables",
  comps_ready: "Comparables analyzed",
  generating_listing: "Drafting listing",
  ready: "Listing ready",
  posting: "Posting to Vinted",
  posted: "Listed on Vinted",
  failed: "Failed",
}

export const STATUS_DESCRIPTIONS: Record<ScanStatus, string> = {
  created: "Queued and waiting for the robot to begin.",
  image_uploaded: "Robot photographed the item and uploaded it to storage.",
  identified: "Vision model extracted brand, size, color, and condition.",
  searching_comps: "Scraping Vinted for similar listings to benchmark the price.",
  comps_ready: "Collected comparable listings and computed a market band.",
  generating_listing: "Composing a Danish listing title and description.",
  ready: "Listing draft is approved and ready to publish.",
  posting: "Uploading photos and publishing to Vinted.",
  posted: "Listing is live on the marketplace.",
  failed: "The pipeline failed — see the error message.",
}

/** Condition codes stored in `scans.condition` map to Vinted labels. */
export const CONDITION_LABELS: Record<number, string> = {
  1: "New without tags",
  2: "Very good",
  3: "Good",
  4: "Satisfactory",
  6: "New with tags",
}

export function statusIndex(status: ScanStatus): number {
  const i = PIPELINE_STEPS.indexOf(status)
  return i < 0 ? 0 : i
}

export function isTerminal(status: ScanStatus): boolean {
  return status === "posted" || status === "failed"
}

export function formatPrice(
  amount: number | string | null | undefined,
  currency: string | null | undefined
): string {
  if (amount == null) return "—"
  const n = typeof amount === "string" ? Number(amount) : amount
  if (!Number.isFinite(n)) return "—"
  const cur = currency ?? "DKK"
  return `${n.toFixed(0)} ${cur}`
}

export function formatRelativeTime(iso: string): string {
  const then = new Date(iso).getTime()
  if (!Number.isFinite(then)) return ""
  const diff = Date.now() - then
  const sec = Math.round(diff / 1000)
  if (sec < 60) return `${sec}s ago`
  const min = Math.round(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr}h ago`
  const d = Math.round(hr / 24)
  return `${d}d ago`
}
