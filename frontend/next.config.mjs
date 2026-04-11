import path from "node:path"
import { fileURLToPath } from "node:url"
import nextEnv from "@next/env"

// Load env vars from the parent directory's .env so the frontend and the
// Python backend share a single source of truth for Supabase credentials.
// `@next/env` ships as CJS with dynamic exports, so Node's ESM named-import
// synthesis can't see `loadEnvConfig` directly — destructure from default.
const { loadEnvConfig } = nextEnv
const __dirname = path.dirname(fileURLToPath(import.meta.url))
loadEnvConfig(path.resolve(__dirname, ".."))

/** @type {import('next').NextConfig} */
const nextConfig = {}

export default nextConfig
