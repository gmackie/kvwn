/**
 * Key handling, kept apart from rendering so it can be tested without a terminal.
 *
 * OpenTUI hands the handler a key event with a `name` (`"up"`, `"escape"`, `"return"`, or the
 * character itself for a printable key) plus modifier flags; this maps that onto one action, and
 * the app reduces the action onto its state.
 */

export type Pane = "workers" | "queues" | "d1"

export type Action =
  | { readonly kind: "quit" }
  | { readonly kind: "pane"; readonly pane: Pane }
  | { readonly kind: "cyclePane"; readonly direction: 1 | -1 }
  | { readonly kind: "move"; readonly delta: number }
  | { readonly kind: "jump"; readonly to: "top" | "bottom" }
  | { readonly kind: "select" }
  | { readonly kind: "refresh" }
  | { readonly kind: "startFilter" }
  | { readonly kind: "filterInput"; readonly text: string }
  | { readonly kind: "filterBackspace" }
  | { readonly kind: "endFilter"; readonly keep: boolean }
  | { readonly kind: "help" }
  | { readonly kind: "back" }
  /** A mouse click on a row: focus that pane and put the cursor there. */
  | { readonly kind: "focusRow"; readonly pane: Pane; readonly index: number }
  /** Start or stop the live tail of the worker whose detail is open. */
  | { readonly kind: "tail" }

/** The part of OpenTUI's key event this module reads; tests build these by hand. */
export interface KeyLike {
  readonly name: string
  readonly ctrl?: boolean | undefined
  readonly shift?: boolean | undefined
  readonly meta?: boolean | undefined
  /** The raw characters, used for filter text so shifted keys type what was pressed. */
  readonly sequence?: string | undefined
}

/** A page is a screenful minus the chrome; the app passes its real row count. */
export interface KeyContext {
  readonly filtering: boolean
  readonly pageSize: number
}

const PANES: Record<string, Pane> = { w: "workers", q: "queues", d: "d1" }

/** A single printable character, with no control modifier: text rather than a command. */
const printable = (key: KeyLike): string | undefined => {
  if (key.ctrl || key.meta) return undefined
  const s = key.sequence && key.sequence.length === 1 ? key.sequence : key.name
  return s.length === 1 && s >= " " && s !== "" ? s : undefined
}

/**
 * While filtering, almost every printable key is text — only Escape, Enter and Backspace are
 * controls. Outside it, letters are commands.
 */
export const actionFor = (key: KeyLike, ctx: KeyContext): Action | undefined => {
  if (key.ctrl && key.name === "c") return { kind: "quit" }

  if (ctx.filtering) {
    switch (key.name) {
      case "escape":
        return { kind: "endFilter", keep: false }
      case "return":
      case "enter":
        return { kind: "endFilter", keep: true }
      case "backspace":
      case "delete":
        return { kind: "filterBackspace" }
      case "up":
        return { kind: "move", delta: -1 }
      case "down":
        return { kind: "move", delta: 1 }
      case "tab":
      case "left":
      case "right":
      case "pageup":
      case "pagedown":
        // Ignore the remaining control keys rather than typing their sequences into the filter.
        return undefined
    }
    const text = printable(key)
    return text ? { kind: "filterInput", text } : undefined
  }

  switch (key.name) {
    case "escape":
      return { kind: "back" }
    case "return":
    case "enter":
      return { kind: "select" }
    case "tab":
      return { kind: "cyclePane", direction: key.shift ? -1 : 1 }
    case "up":
      return { kind: "move", delta: -1 }
    case "down":
      return { kind: "move", delta: 1 }
    case "pageup":
      return { kind: "move", delta: -ctx.pageSize }
    case "pagedown":
      return { kind: "move", delta: ctx.pageSize }
    case "home":
      return { kind: "jump", to: "top" }
    case "end":
      return { kind: "jump", to: "bottom" }
  }

  const ch = printable(key)
  switch (ch) {
    case "k":
      return { kind: "move", delta: -1 }
    case "j":
      return { kind: "move", delta: 1 }
    case "g":
      return { kind: "jump", to: "top" }
    case "G":
      return { kind: "jump", to: "bottom" }
    case "/":
      return { kind: "startFilter" }
    case "r":
      return { kind: "refresh" }
    case "t":
      return { kind: "tail" }
    case "?":
      return { kind: "help" }
    case "Q":
      return { kind: "quit" }
  }
  const pane = ch ? PANES[ch] : undefined
  return pane ? { kind: "pane", pane } : undefined
}

export const PANE_ORDER: ReadonlyArray<Pane> = ["workers", "queues", "d1"]

export const cyclePane = (current: Pane, direction: 1 | -1): Pane => {
  const i = PANE_ORDER.indexOf(current)
  const next = (i + direction + PANE_ORDER.length) % PANE_ORDER.length
  return PANE_ORDER[next] ?? current
}

/** Clamp a moved cursor rather than wrapping: wrapping loses your place in a long list. */
export const moveCursor = (cursor: number, delta: number, length: number): number => {
  if (length === 0) return 0
  return Math.min(length - 1, Math.max(0, cursor + delta))
}
