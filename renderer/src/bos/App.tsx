import { useCallback, useEffect, useState } from "react"
import { HugeiconsIcon } from "@hugeicons/react"
import { AiMagicIcon, AudioWave01Icon, BookOpen01Icon, Home01Icon, Mic01Icon, Settings02Icon } from "@hugeicons/core-free-icons"

import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldSeparator } from "@/components/ui/field"
import { Kbd } from "@/components/ui/kbd"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { HistoryPage } from "@/main-window/history"
import { AiSection, DictationSection, DictionarySection, MicrophoneField, TranscriptionSection, type Save } from "@/settings/App"
import type { SettingsState } from "@/types/bridge"

type PageId = "home" | "dictionary" | "dictation" | "speech" | "ai" | "general"
type Stats = Awaited<ReturnType<typeof window.meetingRecorder.bosStats>>

const PAGES: { id: PageId; label: string; icon: typeof Home01Icon }[] = [
  { id: "home", label: "Home", icon: Home01Icon },
  { id: "dictionary", label: "Dictionary", icon: BookOpen01Icon },
  { id: "dictation", label: "Dictation", icon: Mic01Icon },
  { id: "speech", label: "Speech model", icon: AudioWave01Icon },
  { id: "ai", label: "AI", icon: AiMagicIcon },
  { id: "general", label: "General", icon: Settings02Icon },
]

const pageFor = (value: string | null | undefined): PageId | null =>
  value === "settings" ? "general" : PAGES.some((page) => page.id === value) ? (value as PageId) : null

export function App() {
  const [page, setPage] = useState<PageId>(() => pageFor(new URLSearchParams(window.location.search).get("page")) || "home")
  const [settings, setSettings] = useState<SettingsState | null>(null)
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null)

  useEffect(() => {
    void window.meetingRecorder.getSettings().then(setSettings)
    window.meetingRecorder.onSettingsChanged((next) => setSettings((current) => (current ? { ...current, ...next } : current)))
    window.meetingRecorder.onOpenPage((requested) => {
      const id = pageFor(requested)
      if (id) setPage(id)
    })
  }, [])

  const save = useCallback<Save>(async (update) => {
    try {
      const next = await window.meetingRecorder.saveSettings(update)
      setSettings((current) => (current ? { ...current, ...next } : next))
      setNotice({ tone: "ok", text: "Saved" })
      return true
    } catch (failure) {
      setNotice({ tone: "error", text: (failure as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") })
      return false
    }
  }, [])

  useEffect(() => {
    if (notice?.tone !== "ok") return
    const timer = window.setTimeout(() => setNotice(null), 1600)
    return () => window.clearTimeout(timer)
  }, [notice])

  return (
    <div className="flex h-screen bg-background text-foreground">
      <nav aria-label="Bos Recorder" className="flex w-[220px] shrink-0 flex-col gap-6 border-r border-border px-3 pt-6 pb-4">
        <div className="flex items-center gap-2.5 px-3">
          <span aria-hidden className="size-2.5 rounded-full bg-live" />
          <span className="text-[15px] font-semibold tracking-[-0.01em]">Bos Recorder</span>
        </div>
        <ul className="flex flex-col gap-0.5">
          {PAGES.map((entry) => (
            <li key={entry.id}>
              <button
                type="button"
                aria-current={page === entry.id ? "page" : undefined}
                onClick={() => setPage(entry.id)}
                className={cn(
                  "flex h-9 w-full items-center gap-3 rounded-md px-3 text-[14px] text-muted-foreground outline-none transition-colors duration-100 hover:bg-white/[0.05] hover:text-foreground focus-visible:ring-1 focus-visible:ring-foreground/40",
                  page === entry.id && "bg-white/[0.07] text-foreground",
                )}
              >
                <HugeiconsIcon icon={entry.icon} className="size-[18px] shrink-0" strokeWidth={1.8} />
                {entry.label}
              </button>
            </li>
          ))}
        </ul>
        {notice ? (
          <p role="status" className={cn("mt-auto px-3 text-[12px]", notice.tone === "error" ? "text-rec" : "text-muted-foreground")}>
            {notice.text}
          </p>
        ) : null}
      </nav>
      <main className="flex min-w-0 flex-1 flex-col">
        {!settings ? null : page === "home" ? (
          <Home settings={settings} />
        ) : (
          <ScrollArea className="min-h-0 flex-1">
            <div className="mx-auto flex max-w-[760px] flex-col gap-6 px-10 py-10">
              {page === "dictionary" ? <DictionarySection settings={settings} save={save} /> : null}
              {page === "dictation" ? <DictationSection settings={settings} save={save} /> : null}
              {page === "speech" ? <TranscriptionSection settings={settings} save={save} /> : null}
              {page === "ai" ? <AiSection settings={settings} save={save} /> : null}
              {page === "general" ? <General settings={settings} save={save} /> : null}
            </div>
          </ScrollArea>
        )}
      </main>
    </div>
  )
}

function Home({ settings }: { settings: SettingsState }) {
  const [stats, setStats] = useState<Stats | null>(null)
  const [conflict, setConflict] = useState(false)
  useEffect(() => {
    void window.meetingRecorder.bosEmberConflict().then(setConflict).catch(() => {})
  }, [])
  useEffect(() => {
    const load = () => void window.meetingRecorder.bosStats().then(setStats).catch(() => {})
    load()
    window.meetingRecorder.onHistoryChanged(load)
  }, [])
  const first = String(settings.speakerName || "").split(/\s+/)[0]
  const hold = settings.dictationMode === "toggle" ? "Press" : "Hold"
  const numbers: [string, number][] = stats
    ? [
        ["Words today", stats.todayWords],
        ["This week", stats.weekWords],
        ["All time", stats.totalWords],
        ["Day streak", stats.streak],
      ]
    : []
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-col gap-2 px-10 pt-10 pb-6">
        <h1 className="text-[28px] leading-tight font-semibold tracking-[-0.025em]">{first ? `Welcome back, ${first}` : "Welcome back"}</h1>
        <p className="flex items-center gap-2 text-[14px] text-muted-foreground">
          {settings.dictationEnabled ? (
            <>
              {hold} <Kbd className="text-[12px]">{settings.dictationHotkeyLabel}</Kbd> anywhere and speak. Your words are typed where your cursor is.
            </>
          ) : (
            "Dictation is off. Turn it on under Dictation."
          )}
        </p>
      </header>
      {conflict ? (
        <p role="alert" className="mx-10 mb-6 rounded-md border border-live/30 bg-live/10 px-4 py-3 text-[13px] text-foreground/90">
          Ember is running and listening for the same shortcut, so each dictation would be typed twice. In Ember, open Settings → Dictation
          and turn off “Dictate with a shortcut”. Ember keeps recording meetings.
        </p>
      ) : null}
      {numbers.length ? (
        <dl className="mx-10 mb-6 grid grid-cols-4 divide-x divide-border border-y border-border">
          {numbers.map(([label, value]) => (
            <div key={label} className="flex flex-col gap-1 px-5 py-4 first:pl-0">
              <dt className="text-[12px] text-muted-foreground">{label}</dt>
              <dd className="tabular text-[24px] leading-none font-semibold tracking-[-0.02em]">{value.toLocaleString()}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <HistoryPage enabled={settings.dictationHistory !== false} />
    </div>
  )
}

function General({ settings, save }: { settings: SettingsState; save: Save }) {
  return (
    <>
      <header className="flex flex-col gap-1.5">
        <h2 className="text-[22px] font-semibold tracking-[-0.02em]">General</h2>
        <p className="text-[14px] text-muted-foreground">Your microphone, and how Bos Recorder starts.</p>
      </header>
      <FieldGroup>
        <MicrophoneField settings={settings} save={save} />
        <FieldSeparator />
        <Field orientation="horizontal">
          <FieldContent>
            <FieldLabel htmlFor="launch-at-login">Open at login</FieldLabel>
            <FieldDescription>Starts in the tray when you sign in to Windows, so the shortcut works right away.</FieldDescription>
          </FieldContent>
          <Switch id="launch-at-login" checked={Boolean(settings.launchAtLogin)} onCheckedChange={(checked) => void save({ launchAtLogin: checked })} />
        </Field>
      </FieldGroup>
    </>
  )
}
