import { createContext, useContext, useEffect, useState } from "react"

export type ColorScheme = "default" | "bw" | "dark" | "mono" | "contrast"

type ColorSchemeProviderProps = {
  children: React.ReactNode
  defaultColorScheme?: ColorScheme
  storageKey?: string
}

type ColorSchemeProviderState = {
  colorScheme: ColorScheme
  setColorScheme: (colorScheme: ColorScheme) => void
}

const initialState: ColorSchemeProviderState = {
  colorScheme: "mono",
  setColorScheme: () => null,
}

const ColorSchemeProviderContext = createContext<ColorSchemeProviderState>(initialState)

// The picker offers only the two greyscale schemes; the cream Default, warm
// Dark and black-and-white eReader still exist in index.css but are retired
// from it. A value stored before that — or by a build that still mirrored
// `user_preferences.color_scheme` here — lands on the nearer of the two, so
// nothing can paint a retired scheme. This normalization used to happen in
// Header on the way out of the preferences row; the row is gone, and this is
// now the only reader of the stored value.
const normalizeColorScheme = (
  stored: string | null | undefined,
  fallback: ColorScheme,
): ColorScheme => {
  if (stored === "contrast" || stored === "ereader" || stored === "bw") return "contrast"
  if (stored === "mono") return "mono"
  return stored ? "mono" : fallback
}

export function ColorSchemeProvider({
  children,
  defaultColorScheme = "mono",
  storageKey = "kazura-color-scheme",
  ...props
}: ColorSchemeProviderProps) {
  // Read synchronously so the first paint is already in the right scheme.
  // localStorage throws rather than answering null in a locked-down profile,
  // where the default is a better answer than a blank page.
  const [colorScheme, setColorScheme] = useState<ColorScheme>(() => {
    try {
      return normalizeColorScheme(localStorage.getItem(storageKey), defaultColorScheme)
    } catch {
      return defaultColorScheme
    }
  })

  useEffect(() => {
    const root = window.document.documentElement

    // Remove all color scheme classes
    root.classList.remove("color-scheme-default", "color-scheme-bw", "color-scheme-dark", "color-scheme-mono", "color-scheme-contrast")

    // Add the current color scheme class
    root.classList.add(`color-scheme-${colorScheme}`)
  }, [colorScheme])

  const value = {
    colorScheme,
    setColorScheme: (colorScheme: ColorScheme) => {
      try {
        localStorage.setItem(storageKey, colorScheme)
      } catch {
        /* no-op: the scheme still applies, it just will not outlive the tab */
      }
      setColorScheme(colorScheme)
    },
  }

  return (
    <ColorSchemeProviderContext.Provider {...props} value={value}>
      {children}
    </ColorSchemeProviderContext.Provider>
  )
}

export const useColorScheme = () => {
  const context = useContext(ColorSchemeProviderContext)

  if (context === undefined)
    throw new Error("useColorScheme must be used within a ColorSchemeProvider")

  return context
}
