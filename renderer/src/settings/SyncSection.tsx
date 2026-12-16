import { useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldSeparator } from "@/components/ui/field"
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "@/components/ui/item"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import type { SettingsState, SyncState } from "@/types/bridge"

import { syncStatusLine } from "./sync-format"

type Save = (update: Record<string, unknown>) => Promise<boolean>

const cleanError = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")

function useSyncState() {
  const [state, setState] = useState<SyncState | null>(null)
  useEffect(() => {
    void window.meetingRecorder.syncStatus().then(setState)
    return window.meetingRecorder.onSyncStatus(setState)
  }, [])
  return [state, setState] as const
}

function useNow(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])
  return now
}

const tidy = (folder: string) => folder.replace(/^\/Users\/[^/]+/, "~")

export function SyncSection({ settings, save }: { settings: SettingsState; save: Save }) {
  const [state, setState] = useSyncState()
  const now = useNow(5000)
  const [copying, setCopying] = useState(false)
  const [copyResult, setCopyResult] = useState("")
  const [error, setError] = useState("")
  const sync = settings.sync ?? { enabled: false, root: null, syncRecordings: false, previousNotesDir: null }
  const roots = state?.roots ?? []
  const folders = sync.root && !roots.includes(sync.root) ? [...roots, sync.root] : roots
  const status = syncStatusLine(state ? { ...state, ...sync } : null, now)

  const update = async (changes: Partial<typeof sync>) => {
    setError("")
    if (await save({ sync: { ...sync, ...changes } })) setState(await window.meetingRecorder.syncStatus())
  }

  const choose = async () => {
    const folder = await window.meetingRecorder.chooseSyncRoot()
    if (folder) await update({ root: folder })
  }

  const copyExisting = async () => {
    setCopying(true)
    setCopyResult("")
    setError("")
    try {
      const { copied, skipped } = await window.meetingRecorder.copyExistingNotes()
      const files = copied === 1 ? "1 item" : `${copied} items`
      setCopyResult(skipped ? `Copied ${files}. ${skipped} already there were left as they were.` : `Copied ${files}`)
    } catch (failure) {
      setError(cleanError(failure))
    } finally {
      setCopying(false)
    }
  }

  return (
    <>
      <header className="flex flex-col gap-1.5 pb-6">
        <h1 className="text-[20px] font-semibold tracking-[-0.015em]">Sync</h1>
        <p className="max-w-[60ch] text-[13px] leading-5 text-muted-foreground">
          Share meeting notes, your dictionary, note templates and meeting folders with your other computers through Google Drive for Desktop. Ember
          only reads and writes files in that folder; Drive does the uploading.
        </p>
      </header>
      <FieldGroup>
        <Field>
          <FieldLabel>Google Drive folder</FieldLabel>
          {folders.length ? (
            <ItemGroup className="border-t border-border">
              {folders.map((folder) => {
                const selected = folder === sync.root
                return (
                  <Item key={folder} className="relative rounded-none border-0 border-b border-border py-3 pr-0 pl-5">
                    {selected ? <span aria-hidden className="absolute top-1/2 left-0 block h-px w-3 bg-foreground" /> : null}
                    <ItemContent>
                      <ItemTitle className="text-[14px] font-normal">
                        {tidy(folder)}
                        {selected ? <span className="ml-2 text-[12px] font-medium text-foreground">In use</span> : null}
                        {!roots.includes(folder) ? <span className="ml-2 text-[12px] text-faint">Not found right now</span> : null}
                      </ItemTitle>
                    </ItemContent>
                    {!selected ? (
                      <ItemActions>
                        <Button size="sm" variant="secondary" onClick={() => void update({ root: folder })}>
                          Use
                        </Button>
                      </ItemActions>
                    ) : null}
                  </Item>
                )
              })}
            </ItemGroup>
          ) : (
            <FieldDescription>
              Google Drive for Desktop doesn't seem to be running on this computer. Start it and sign in, or choose the folder yourself.
            </FieldDescription>
          )}
          <div>
            <Button variant="secondary" onClick={() => void choose()}>
              {folders.length ? "Choose another folder…" : "Choose folder…"}
            </Button>
          </div>
        </Field>
        <FieldSeparator />
        <Field orientation="horizontal">
          <FieldContent>
            <FieldLabel htmlFor="sync-enabled">Sync through this folder</FieldLabel>
            {status ? (
              <FieldDescription
                aria-live="polite"
                className={cn("tabular", status.tone === "error" && "text-rec", status.tone === "ok" && "text-foreground/80")}
              >
                {status.text}
              </FieldDescription>
            ) : (
              <FieldDescription>
                {sync.root ? "Notes are saved in the Ember/Meetings folder inside it." : "Pick a Google Drive folder first"}
              </FieldDescription>
            )}
          </FieldContent>
          <Switch id="sync-enabled" checked={sync.enabled} disabled={!sync.root} onCheckedChange={(checked) => void update({ enabled: checked })} />
        </Field>
        {sync.enabled ? (
          <>
            {sync.previousNotesDir ? (
              <>
                <FieldSeparator />
                <Field>
                  <FieldLabel>Notes from before</FieldLabel>
                  <FieldDescription>
                    Copies the notes, audio and saved screens from {tidy(sync.previousNotesDir)} into the sync folder. Nothing is moved, and files already there are kept.
                  </FieldDescription>
                  <div className="flex items-center gap-3">
                    <Button variant="secondary" disabled={copying || state?.state !== "ok"} onClick={() => void copyExisting()}>
                      {copying ? "Copying…" : "Copy existing notes"}
                    </Button>
                    {copyResult ? <span className="tabular text-[12px] text-muted-foreground">{copyResult}</span> : null}
                  </div>
                </Field>
              </>
            ) : null}
            <FieldSeparator />
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="sync-recordings">Sync screen recordings</FieldLabel>
                <FieldDescription>Copies each finished recording to Ember/Recordings. Recordings can be large; Drive uploads them in the background.</FieldDescription>
              </FieldContent>
              <Switch id="sync-recordings" checked={sync.syncRecordings} onCheckedChange={(checked) => void update({ syncRecordings: checked })} />
            </Field>
          </>
        ) : null}
        {error ? <p className="text-[13px] text-rec">{error}</p> : null}
      </FieldGroup>
    </>
  )
}
