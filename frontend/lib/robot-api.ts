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
 * When true, `useRobotJoints` skips the real `/robot/joints/stream` SSE
 * connection and emits a deterministic idle-motion loop. Flip to false to
 * attempt the real stream — if it errors or never connects, the hook
 * automatically falls back to the same mock motion so the viewer stays
 * alive either way.
 */
const USE_MOCK_ROBOT_JOINTS = false

/**
 * Subscribe to `/robot/joints/stream` as an SSE feed.
 *
 * Reconnects automatically when the robot API URL changes. Returns the most
 * recent positions so consumers can drive a URDF viewer, widgets, etc.
 *
 * When `USE_MOCK_ROBOT_JOINTS` is true, or whenever the real SSE connection
 * isn't producing live data (no API URL, connecting, errored), the hook
 * falls back to a gentle idle-motion loop so the URDF viewer keeps animating.
 */
export function useRobotJoints(): RobotJointState {
  const mockPositions = useMockJointMotion()
  const real = useRealRobotJoints(USE_MOCK_ROBOT_JOINTS)

  if (USE_MOCK_ROBOT_JOINTS) {
    return {
      positions: mockPositions,
      status: "live",
      error: null,
      updatedAt: null,
    }
  }

  // Real stream is healthy — use it verbatim.
  if (real.status === "live") return real

  // Otherwise fall back to mock positions so the viewer keeps moving, but
  // pass through whatever status/error the real stream is reporting so the
  // UI can still surface "connecting…" / "error" to the user if it wants to.
  return {
    positions: mockPositions,
    status: real.status,
    error: real.error,
    updatedAt: real.updatedAt,
  }
}

/** rAF-driven sine-wave idle motion. Cheap to run unconditionally. */
function useMockJointMotion(): JointPositions {
  const [positions, setPositions] = useState<JointPositions>(MOCK_ZEROS)

  useEffect(() => {
    const start = performance.now()
    let raf = 0
    const tick = (now: number) => {
      const t = (now - start) / 1000
      const next: JointPositions = {}
      for (const [name, cfg] of Object.entries(MOCK_IDLE_MOTION)) {
        next[name] =
          cfg.bias +
          cfg.amplitude * Math.sin(2 * Math.PI * cfg.freq * t + cfg.phase)
      }
      setPositions(next)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])

  return positions
}

/**
 * Real-stream implementation: opens an `EventSource` to the robot API and
 * tracks its state. `disabled` short-circuits the effect entirely so no
 * network request fires when the caller is in mock-only mode.
 */
function useRealRobotJoints(disabled: boolean): RobotJointState {
  const { url: robotApiUrl, loaded } = useRobotApiUrl()
  const [positions, setPositions] = useState<JointPositions>({})
  const [status, setStatus] = useState<RobotJointState["status"]>("idle")
  const [error, setError] = useState<string | null>(null)
  const [updatedAt, setUpdatedAt] = useState<number | null>(null)

  useEffect(() => {
    if (disabled) return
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
  }, [disabled, loaded, robotApiUrl])

  return { positions, status, error, updatedAt }
}

/** Initial pose before the idle-motion loop kicks in. */
const MOCK_ZEROS: JointPositions = {
  joint_1: 0,
  joint_2: 0,
  joint_3: 0,
  joint_4: 0,
  joint_5: 0,
  joint_6: 0,
  gripper: 0,
}

/**
 * Per-joint idle motion — sine waves with different phases so the arm
 * "breathes" gently without any joint lining up with another. Amplitudes
 * are small enough to stay well inside the URDF joint limits.
 */
const MOCK_IDLE_MOTION: Record<
  string,
  { bias: number; amplitude: number; freq: number; phase: number }
> = {
  joint_1: { bias: 0, amplitude: 0.25, freq: 0.12, phase: 0 },
  joint_2: { bias: 0.3, amplitude: 0.18, freq: 0.17, phase: 0.8 },
  joint_3: { bias: 0.4, amplitude: 0.22, freq: 0.1, phase: 1.6 },
  joint_4: { bias: 0, amplitude: 0.3, freq: 0.22, phase: 2.4 },
  joint_5: { bias: 0, amplitude: 0.35, freq: 0.27, phase: 3.2 },
  joint_6: { bias: 0, amplitude: 0.5, freq: 0.33, phase: 4.0 },
  // Gripper is normalized 0..1; keep it oscillating fully open <-> fully closed.
  gripper: { bias: 0.5, amplitude: 0.5, freq: 0.2, phase: 0 },
}
