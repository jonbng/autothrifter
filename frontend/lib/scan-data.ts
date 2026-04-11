import "server-only"

import { supabase } from "./supabase"
import type { Scan, SimilarProduct } from "./scans"

/** Fetch the most recent scans for the overview page. */
export async function listScans(limit = 60): Promise<Scan[]> {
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
 * Pick a scan to drive the live view. Prefers the most recent scan that has
 * at least one similar product so the UI always has something to show.
 */
export async function getLiveScan(): Promise<{
  scan: Scan
  similar: SimilarProduct[]
} | null> {
  const { data: candidates, error } = await supabase
    .from("scans")
    .select(
      "id,status,error_message,photos,search_query,title,description,price,category,condition,color,brand,size,material,package_size,model,created_at,updated_at"
    )
    .not("title", "is", null)
    .order("created_at", { ascending: false })
    .limit(8)

  if (error) throw new Error(`Failed to fetch live scan: ${error.message}`)
  if (!candidates || candidates.length === 0) return null

  for (const scan of candidates as Scan[]) {
    const { data: similar } = await supabase
      .from("similar_products")
      .select("*")
      .eq("scan_id", scan.id)
      .order("position", { ascending: true })
      .limit(12)
    if (similar && similar.length > 0) {
      return { scan, similar: similar as SimilarProduct[] }
    }
  }

  return { scan: candidates[0] as Scan, similar: [] }
}

/** Fetch one scan and its similar products for `/live/[id]`. */
export async function getScanWithSimilarById(
  scanId: string
): Promise<{ scan: Scan; similar: SimilarProduct[] } | null> {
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
