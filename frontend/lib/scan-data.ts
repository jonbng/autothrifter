import "server-only"

import { getSupabase } from "./supabase"
import type { Scan, SimilarProduct } from "./scans"

/** Fetch the most recent scans for the overview page. */
export async function listScans(limit = 60): Promise<Scan[]> {
  const supabase = getSupabase()
  const { data, error } = await supabase
    .from("scans")
    .select(
      "id,status,error_message,photos,search_query,title,description,price,category,condition,color,brand,size,material,package_size,model,created_at,updated_at"
    )
    .order("created_at", { ascending: false })
    .limit(limit)

  if (error) throw new Error(`Failed to list scans: ${error.message}`)
  return (data ?? []) as Scan[]
}

/**
 * Fetch a scan to drive the live view. Returns the scan whose id is passed,
 * or the most recently-created scan when no id is given. Similar products
 * are returned in position order, and may be empty — the live view renders
 * a state-appropriate scene regardless.
 */
export async function getLiveScan(id?: string): Promise<{
  scan: Scan
  similar: SimilarProduct[]
} | null> {
  const supabase = getSupabase()
  const baseSelect =
    "id,status,error_message,photos,search_query,title,description,price,category,condition,color,brand,size,material,package_size,model,created_at,updated_at"

  const query = id
    ? supabase.from("scans").select(baseSelect).eq("id", id).limit(1)
    : supabase
        .from("scans")
        .select(baseSelect)
        .order("created_at", { ascending: false })
        .limit(1)

  const { data: scans, error } = await query
  if (error) throw new Error(`Failed to fetch live scan: ${error.message}`)
  if (!scans || scans.length === 0) return null

  const scan = scans[0] as Scan

  const { data: similar, error: similarErr } = await supabase
    .from("similar_products")
    .select("*")
    .eq("scan_id", scan.id)
    .order("position", { ascending: true })
    .limit(12)
  if (similarErr) {
    throw new Error(`Failed to fetch similar products: ${similarErr.message}`)
  }

  return { scan, similar: (similar ?? []) as SimilarProduct[] }
}

/** Fetch one scan and its similar products for `/live/[id]`. */
export async function getScanWithSimilarById(
  scanId: string
): Promise<{ scan: Scan; similar: SimilarProduct[] } | null> {
  const supabase = getSupabase()
  const { data: scanRow, error } = await supabase
    .from("scans")
    .select(
      "id,status,error_message,photos,search_query,title,description,price,category,condition,color,brand,size,material,package_size,model,created_at,updated_at"
    )
    .eq("id", scanId)
    .maybeSingle()

  if (error) throw new Error(`Failed to fetch scan: ${error.message}`)
  if (!scanRow) return null

  const { data: similar } = await supabase
    .from("similar_products")
    .select("*")
    .eq("scan_id", scanId)
    .order("position", { ascending: true })
    .limit(12)

  return {
    scan: scanRow as Scan,
    similar: (similar ?? []) as SimilarProduct[],
  }
}
