"use client"

import { useCallback, useEffect, useState } from "react"

const STORAGE_KEY = "robot-api-url"

// Inlined by Next.js at build time. Set this to force a fixed URL (e.g. when
// starting the dev server:
//   NEXT_PUBLIC_ROBOT_API_URL=http://192.168.1.42:8000 bun run dev
// When set, the UI hides the edit controls and ignores localStorage.
const ENV_URL = process.env.NEXT_PUBLIC_ROBOT_API_URL ?? null

/**
 * Read the robot API URL synchronously. Returns the env override if set,
 * otherwise the value persisted in localStorage (or null on the server / if
 * the user hasn't configured one yet).
 */
export function getRobotApiUrl(): string | null {
  if (ENV_URL) return ENV_URL
  if (typeof window === "undefined") return null
  try {
    return window.localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

export function isRobotApiUrlForced(): boolean {
  return Boolean(ENV_URL)
}

type UseRobotApiUrlResult = {
  /** Current URL, or null if not yet configured. */
  url: string | null
  /** True once we've finished reading from localStorage on the client. */
  loaded: boolean
  /** True when the URL is pinned by NEXT_PUBLIC_ROBOT_API_URL. */
  forced: boolean
  setUrl: (next: string) => void
  clearUrl: () => void
}

/** React hook for reading / updating the robot API URL. */
export function useRobotApiUrl(): UseRobotApiUrlResult {
  const [url, setUrlState] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (ENV_URL) {
      setUrlState(ENV_URL)
      setLoaded(true)
      return
    }
    try {
      setUrlState(window.localStorage.getItem(STORAGE_KEY))
    } catch {
      // localStorage can throw in private mode — treat as unset.
    }
    setLoaded(true)
  }, [])

  const setUrl = useCallback((next: string) => {
    if (ENV_URL) return
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // Ignore write failures — state still updates in-memory.
    }
    setUrlState(next)
  }, [])

  const clearUrl = useCallback(() => {
    if (ENV_URL) return
    try {
      window.localStorage.removeItem(STORAGE_KEY)
    } catch {
      // Ignore.
    }
    setUrlState(null)
  }, [])

  return { url, loaded, forced: Boolean(ENV_URL), setUrl, clearUrl }
}
