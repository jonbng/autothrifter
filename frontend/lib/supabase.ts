import "server-only"

import { createClient, type SupabaseClient } from "@supabase/supabase-js"

// Cached client so repeated calls within a single request share one instance.
let cached: SupabaseClient | null = null

/**
 * Lazily returns a service-role Supabase client.
 *
 * The env check runs on first call, not at module load — so routes that never
 * touch Supabase (or Next's build-time page-data collection for dynamic
 * routes) won't explode when the vars are missing. Only actual query paths
 * surface the error, and at that point a 500 is the right signal anyway.
 *
 * Service-role client. Bypasses RLS — only call from server components,
 * server actions, route handlers, or other server-only code.
 */
export function getSupabase(): SupabaseClient {
  if (cached) return cached

  const supabaseUrl = process.env.SUPABASE_URL
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY

  if (!supabaseUrl || !supabaseSecretKey) {
    throw new Error(
      "Missing SUPABASE_URL or SUPABASE_SECRET_KEY. Set them in the environment (locally: ../.env via next.config.mjs; on Vercel: project settings)."
    )
  }

  cached = createClient(supabaseUrl, supabaseSecretKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  })
  return cached
}
