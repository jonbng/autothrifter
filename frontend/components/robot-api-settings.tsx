"use client"

import { useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { useRobotApiUrl } from "@/lib/robot-api"

export function RobotApiSettings() {
  const { url, loaded, forced, setUrl } = useRobotApiUrl()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState("")
  const inputRef = useRef<HTMLInputElement>(null)
  // HIIII
  // Auto-open the dialog on first load when the user hasn't configured a URL
  // yet (and the env var isn't forcing one).
  useEffect(() => {
    if (loaded && !url && !forced) setOpen(true)
  }, [loaded, url, forced])

  // Reset the draft whenever we open the dialog.
  useEffect(() => {
    if (open) {
      setDraft(url ?? "")
      // Next tick so the input is mounted before we focus it.
      queueMicrotask(() => inputRef.current?.focus())
    }
  }, [open, url])

  // Allow Escape to close — but only when there's already a saved URL
  // (otherwise we'd leave the app in a half-configured state).
  useEffect(() => {
    if (!open) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && url) setOpen(false)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [open, url])

  if (!loaded) return null

  const canCancel = Boolean(url)
  const trimmed = draft.trim()

  function save() {
    if (!trimmed) return
    setUrl(trimmed)
    setOpen(false)
  }

  return (
    <>
      <div className="flex items-center gap-2">
        {url && (
          <span
            className="text-muted-foreground max-w-[40ch] truncate font-mono text-xs"
            title={url}
          >
            {url}
          </span>
        )}
        {forced ? (
          <span className="text-muted-foreground text-xs">(set via env)</span>
        ) : (
          <Button
            variant="outline"
            size="xs"
            onClick={() => setOpen(true)}
            aria-haspopup="dialog"
          >
            {url ? "Change API" : "Set robot API"}
          </Button>
        )}
      </div>

      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="robot-api-dialog-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && canCancel) {
              setOpen(false)
            }
          }}
        >
          <div className="border-border bg-background w-full max-w-md rounded-xl border p-5 shadow-lg">
            <h2
              id="robot-api-dialog-title"
              className="text-base font-medium"
            >
              Robot API URL
            </h2>
            <p className="text-muted-foreground mt-1 text-xs">
              Enter the base URL of your robot&rsquo;s HTTP API. Stored in this
              browser only.
            </p>
            <input
              ref={inputRef}
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  save()
                }
              }}
              placeholder="http://192.168.1.42:8000"
              className="border-input bg-background focus-visible:border-ring focus-visible:ring-ring/50 mt-4 h-9 w-full rounded-md border px-3 font-mono text-sm outline-none focus-visible:ring-3"
            />
            <div className="mt-4 flex justify-end gap-2">
              {canCancel && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setOpen(false)}
                >
                  Cancel
                </Button>
              )}
              <Button size="sm" onClick={save} disabled={!trimmed}>
                Save
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
