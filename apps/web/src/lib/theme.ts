import { useCallback, useEffect, useState } from "react"

export type Theme = "light" | "dark"
const KEY = "kvwn.theme"

const read = (): Theme => {
  try {
    const stored = localStorage.getItem(KEY)
    if (stored === "dark" || stored === "light") return stored
  } catch {
    // ignore
  }
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light"
}

/** Kumo reads `data-mode="dark"` on the root element. */
export const useTheme = (): [Theme, () => void] => {
  const [theme, setTheme] = useState<Theme>(read)
  useEffect(() => {
    document.documentElement.dataset.mode = theme
    try {
      localStorage.setItem(KEY, theme)
    } catch {
      // ignore
    }
  }, [theme])
  const toggle = useCallback(() => setTheme((t) => (t === "dark" ? "light" : "dark")), [])
  return [theme, toggle]
}
