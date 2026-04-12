"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { useRobotApiUrl } from "@/lib/robot-api"
import { cn } from "@/lib/utils"

/** Static path under `frontend/public/tmp` (typically symlinked to repo `tmp/hat-video.mp4`). */
export const DEV_LOOP_VIDEO_SRC = "/tmp/hat-video.mp4"

type Props = {
  /** Optional CSS class applied to the outer container. */
  className?: string
  /** Path suffix on the robot API to hit. */
  path?: string
}

type Status = "idle" | "loading" | "live" | "error"

/** Local file video for dev (`?dev=true`) — plays once, then holds the last frame. */
export function DevLoopVideoFeed({ className }: { className?: string }) {
  const videoRef = useRef<HTMLVideoElement>(null)

  /** Without this, some engines leave the compositor on frame 0 after `ended`. */
  const onEnded = useCallback(() => {
    const el = videoRef.current
    if (!el) return
    const d = el.duration
    if (!Number.isFinite(d) || d <= 0) return
    el.pause()
    // Seeking to `duration` often snaps wrong; land on the last decodable instant.
    const epsilon = Math.min(1 / 24, d * 0.001)
    el.currentTime = Math.max(0, d - epsilon)
  }, [])

  return (
    <div
      className={cn(
        "relative min-h-0 overflow-hidden bg-black text-muted-foreground",
        className
      )}
    >
      <video
        ref={videoRef}
        className="absolute inset-0 size-full object-cover"
        src={DEV_LOOP_VIDEO_SRC}
        autoPlay
        muted
        playsInline
        onEnded={onEnded}
      />
      <div className="absolute top-2 left-2 flex items-center gap-1.5 rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-medium tracking-wide text-white uppercase">
        <span className="inline-block h-1.5 w-1.5 rounded-full bg-amber-400" />
        Dev
      </div>
    </div>
  )
}

/**
 * Live MJPEG camera feed from the robot's FastAPI backend.
 *
 * The browser natively plays `multipart/x-mixed-replace` inside an <img>, so
 * we just point the src at `${robotApiUrl}${path}`. A cache-busting query
 * param forces a fresh connection when the URL changes or the user retries.
 */
export function CameraFeed({ className, path = "/camera/stream" }: Props) {
  const { url: robotApiUrl, loaded } = useRobotApiUrl()
  const [status, setStatus] = useState<Status>("idle")
  const [nonce, setNonce] = useState(0)

  const streamUrl = useMemo(() => {
    if (!robotApiUrl) return null
    // Strip a trailing slash so we don't end up with `//camera/stream`.
    const base = robotApiUrl.replace(/\/$/, "")
    return `${base}${path}?t=${nonce}`
  }, [robotApiUrl, path, nonce])

  // Reset to loading whenever we switch to a new stream URL.
  useEffect(() => {
    if (streamUrl) setStatus("loading")
    else setStatus("idle")
  }, [streamUrl])

  if (!loaded) return null

  return (
    <div
      className={cn(
        "relative min-h-0 overflow-hidden bg-muted/40 text-muted-foreground",
        className
      )}
    >
      {!robotApiUrl && (
        <p className="absolute inset-0 flex items-center justify-center px-4 text-center text-xs">
          Set the robot API URL to see the live camera feed.
        </p>
      )}

      {streamUrl && (
        <>
          {/* The img element itself is always mounted so onLoad/onError fire.
              We only hide it visually while we're waiting on the first frame. */}
          <img
            key={streamUrl}
            src={streamUrl}
            alt="Live camera feed"
            className={cn(
              "absolute inset-0 size-full object-cover transition-opacity",
              status === "live" ? "opacity-100" : "opacity-0"
            )}
            onLoad={() => setStatus("live")}
            onError={() => setStatus("error")}
          />

          {status === "loading" && (
            <p className="absolute inset-0 flex items-center justify-center text-xs">
              Connecting to camera…
            </p>
          )}

          {status === "error" && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center">
              <p className="text-xs">
                Couldn&rsquo;t reach the camera stream. Check that the API is
                running and CORS is allowed.
              </p>
              <button
                type="button"
                className="border-border hover:bg-accent rounded-md border px-2 py-1 text-xs"
                onClick={() => setNonce((n) => n + 1)}
              >
                Retry
              </button>
            </div>
          )}

          {status === "live" && (
            <div className="absolute top-2 left-2 flex items-center gap-1.5 rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-medium tracking-wide text-white uppercase">
              <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />
              Live
            </div>
          )}
        </>
      )}
    </div>
  )
}
