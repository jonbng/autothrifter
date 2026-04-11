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

// ---------------------------------------------------------------------------
// Robot joint streaming
// ---------------------------------------------------------------------------

export type JointPositions = Record<string, number>

export type RobotJointState = {
  /** Latest joint positions keyed by motor name (joint_1, …, gripper). */
  positions: JointPositions
  /** Connection state of the underlying EventSource. */
  status: "idle" | "connecting" | "live" | "error"
  /** Error string from the API (or null while healthy). */
  error: string | null
  /** Epoch seconds for the most recent update (server clock). */
  updatedAt: number | null
}

/**
 * Subscribe to `/robot/joints/stream` as an SSE feed.
 *
 * Reconnects automatically when the robot API URL changes. Returns the most
 * recent positions so consumers can drive a URDF viewer, widgets, etc.
 */
export function useRobotJoints(): RobotJointState {
  const { url: robotApiUrl, loaded } = useRobotApiUrl()
  const [positions, setPositions] = useState<JointPositions>({})
  const [status, setStatus] = useState<RobotJointState["status"]>("idle")
  const [error, setError] = useState<string | null>(null)
  const [updatedAt, setUpdatedAt] = useState<number | null>(null)

  useEffect(() => {
    if (!loaded) return
    if (!robotApiUrl) {
      setStatus("idle")
      setPositions({})
      setError(null)
      setUpdatedAt(null)
      return
    }

    const base = robotApiUrl.replace(/\/$/, "")
    const streamUrl = `${base}/robot/joints/stream`

    setStatus("connecting")
    setError(null)

    const source = new EventSource(streamUrl)

    source.onopen = () => {
      setStatus("connecting")
    }

    source.onmessage = (ev) => {
      try {
        const payload = JSON.parse(ev.data) as {
          id?: number
          updated_at?: number
          positions?: JointPositions
          error?: string
        }
        if (payload.error) {
          setError(payload.error)
          setStatus("error")
          return
        }
        if (payload.positions) {
          setPositions(payload.positions)
          setStatus("live")
          setError(null)
          if (typeof payload.updated_at === "number") {
            setUpdatedAt(payload.updated_at)
          }
        }
      } catch {
        // Malformed payload — drop it silently; next tick will overwrite.
      }
    }

    source.addEventListener("error", (ev) => {
      // The server-sent "error" event (named) carries a JSON body. The
      // generic onerror handler below catches network-level failures and
      // doesn't have a `data` field — bail if that's what this is.
      const data = (ev as MessageEvent).data
      if (typeof data === "string" && data.length > 0) {
        try {
          const payload = JSON.parse(data) as { error?: string }
          if (payload.error) setError(payload.error)
        } catch {
          setError(data)
        }
      }
      setStatus("error")
    })

    source.onerror = () => {
      // EventSource will try to reconnect on its own; just surface the
      // state. Don't close — closing would disable the auto-retry.
      setStatus("error")
    }

    return () => {
      source.close()
    }
  }, [loaded, robotApiUrl])

  return { positions, status, error, updatedAt }
}
