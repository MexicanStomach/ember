// Pure helpers for the Sync and Templates settings pages.
import type { CustomTemplate, SyncState } from "@/types/bridge"

function ago(at: number, now: number) {
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return `${seconds} s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  return `${Math.round(minutes / 60)} h ago`
}

/**
 * "Synced 12 s ago · 2 devices" (plus any notice, such as notes copied in after Google Drive was
 * offline), the error in plain words, or null when sync is off.
 */
export function syncStatusLine(state: SyncState | null, now: number): { tone: "ok" | "error" | "quiet"; text: string } | null {
  if (!state?.enabled) return null
  if (state.state === "error") return { tone: "error", text: state.message }
  if (state.state !== "ok") return { tone: "quiet", text: "Starting…" }
  if (!state.lastSyncAt) return state.notice ? { tone: "ok", text: state.notice } : { tone: "quiet", text: "Checking the folder…" }
  const devices = state.devices === 1 ? "1 device" : `${state.devices} devices`
  const synced = `Synced ${ago(state.lastSyncAt, now)} · ${devices}`
  return { tone: "ok", text: state.notice ? `${synced} · ${state.notice}` : synced }
}

/** One heading per line, trimmed, without repeats. */
export function sectionsFromText(text: string): string[] {
  const seen = new Set<string>()
  const sections: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const heading = line.replace(/\s+/g, " ").trim()
    if (!heading || seen.has(heading.toLowerCase())) continue
    seen.add(heading.toLowerCase())
    sections.push(heading)
  }
  return sections
}

let counter = 0
export function newTemplateId(): string {
  counter = (counter + 1) % 1296
  return `custom-${Date.now().toString(36)}${counter.toString(36).padStart(2, "0")}${Math.random().toString(36).slice(2, 6)}`
}

export type TemplateDraft = { id: string; name: string; instructions: string; sections: string[] }

/** What Settings saves: the live templates, without timestamps (the store stamps changes). */
export function customTemplateMap(custom: Record<string, CustomTemplate> | undefined): Record<string, TemplateDraft> {
  const map: Record<string, TemplateDraft> = {}
  for (const template of Object.values(custom ?? {})) {
    if (template.deleted || !template.name) continue
    map[template.id] = { id: template.id, name: template.name, instructions: template.instructions ?? "", sections: template.sections ?? [] }
  }
  return map
}
