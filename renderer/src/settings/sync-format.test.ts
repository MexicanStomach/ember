import { describe, expect, test } from "bun:test"

import { customTemplateMap, newTemplateId, sectionsFromText, syncStatusLine } from "./sync-format"
import type { SyncState } from "@/types/bridge"

const base: SyncState = {
  enabled: true,
  root: "G:\\My Drive",
  syncRecordings: false,
  previousNotesDir: null,
  state: "ok",
  message: "",
  lastSyncAt: 1_000,
  devices: 2,
  notesDir: "",
  roots: [],
}

describe("sync status line", () => {
  test("shows how long ago and how many devices", () => {
    expect(syncStatusLine(base, 13_000)).toEqual({ tone: "ok", text: "Synced 12 s ago · 2 devices" })
    expect(syncStatusLine({ ...base, devices: 1 }, 1_000 + 5 * 60_000)?.text).toBe("Synced 5 min ago · 1 device")
  })
  test("shows the error in plain words", () => {
    expect(syncStatusLine({ ...base, state: "error", message: "Sync folder not found. Is Google Drive running?" }, 0)).toEqual({
      tone: "error",
      text: "Sync folder not found. Is Google Drive running?",
    })
  })
  test("adds the notes copied in after Google Drive was offline", () => {
    const notice = "Copied 2 notes recorded while Google Drive was offline"
    expect(syncStatusLine({ ...base, notice }, 13_000)).toEqual({ tone: "ok", text: `Synced 12 s ago · 2 devices · ${notice}` })
    expect(syncStatusLine({ ...base, lastSyncAt: null, notice }, 0)).toEqual({ tone: "ok", text: notice })
    expect(syncStatusLine({ ...base, notice: "" }, 13_000)?.text).toBe("Synced 12 s ago · 2 devices")
  })
  test("is empty when sync is off", () => {
    expect(syncStatusLine({ ...base, enabled: false }, 0)).toBeNull()
    expect(syncStatusLine(null, 0)).toBeNull()
  })
})

describe("template helpers", () => {
  test("sections are one per line, trimmed and without repeats", () => {
    expect(sectionsFromText(" Wins \n\nBlockers\nwins\n")).toEqual(["Wins", "Blockers"])
  })
  test("new ids are accepted by the settings store", () => {
    expect(newTemplateId()).toMatch(/^custom-[a-z0-9]{1,24}$/)
    expect(newTemplateId()).not.toBe(newTemplateId())
  })
  test("the saved map leaves out deleted templates and their timestamps", () => {
    expect(
      customTemplateMap({
        "custom-a": { id: "custom-a", name: "A", instructions: "", sections: ["X"], updatedAt: 3 },
        "custom-b": { id: "custom-b", deleted: true, updatedAt: 4 },
      }),
    ).toEqual({ "custom-a": { id: "custom-a", name: "A", instructions: "", sections: ["X"] } })
  })
})
