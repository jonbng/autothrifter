"use client"

import { createContext, useContext, useState, type ReactNode } from "react"

interface ScanSettings {
  skipArm: boolean
  setSkipArm: (v: boolean) => void
  useLocalCam: boolean
  setUseLocalCam: (v: boolean) => void
}

const ScanSettingsContext = createContext<ScanSettings | null>(null)

export function ScanSettingsProvider({ children }: { children: ReactNode }) {
  const [skipArm, setSkipArm] = useState(true)
  const [useLocalCam, setUseLocalCam] = useState(true)

  return (
    <ScanSettingsContext.Provider value={{ skipArm, setSkipArm, useLocalCam, setUseLocalCam }}>
      {children}
    </ScanSettingsContext.Provider>
  )
}

export function useScanSettings() {
  const ctx = useContext(ScanSettingsContext)
  if (!ctx) throw new Error("useScanSettings must be used within ScanSettingsProvider")
  return ctx
}
