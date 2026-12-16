import { useEffect, useState } from "react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item"
import { Textarea } from "@/components/ui/textarea"
import type { NoteTemplateInfo, SettingsState } from "@/types/bridge"

import { customTemplateMap, newTemplateId, sectionsFromText, type TemplateDraft } from "./sync-format"

type Save = (update: Record<string, unknown>) => Promise<boolean>

type Editing = { draft: TemplateDraft; sectionsText: string; isNew: boolean }

function summary(template: NoteTemplateInfo) {
  return template.sections.length ? template.sections.join(" · ") : "Summary, decisions and action items only"
}

function TemplateEditor({ editing, onChange, onSave, onCancel }: { editing: Editing; onChange: (next: Editing) => void; onSave: () => void; onCancel: () => void }) {
  const { draft, sectionsText } = editing
  const id = draft.id
  return (
    <div className="flex flex-col gap-4 border-b border-border py-5 pl-5">
      <Field>
        <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
        <Input
          id={`${id}-name`}
          autoFocus
          maxLength={40}
          value={draft.name}
          placeholder="Board review"
          className="max-w-[320px]"
          onChange={(event) => onChange({ ...editing, draft: { ...draft, name: event.target.value } })}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-focus`}>What should the notes focus on?</FieldLabel>
        <Textarea
          id={`${id}-focus`}
          rows={3}
          maxLength={1000}
          value={draft.instructions}
          placeholder="The numbers discussed, what the board asked for, and who owns each follow-up."
          className="max-w-[520px]"
          onChange={(event) => onChange({ ...editing, draft: { ...draft, instructions: event.target.value } })}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-sections`}>Sections</FieldLabel>
        <Textarea
          id={`${id}-sections`}
          rows={4}
          value={sectionsText}
          placeholder={"Metrics\nAsks\nRisks"}
          className="max-w-[520px]"
          onChange={(event) => onChange({ ...editing, sectionsText: event.target.value })}
        />
        <FieldDescription>One heading per line, added after the summary in this order. Leave it empty for summary, decisions and actions only.</FieldDescription>
      </Field>
      <div className="flex gap-2">
        <Button disabled={!draft.name.trim()} onClick={onSave}>
          {editing.isNew ? "Add template" : "Save template"}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

export function TemplatesSection({ settings, save }: { settings: SettingsState; save: Save }) {
  const [templates, setTemplates] = useState<NoteTemplateInfo[]>([])
  const [editing, setEditing] = useState<Editing | null>(null)
  const [removing, setRemoving] = useState<NoteTemplateInfo | null>(null)

  useEffect(() => {
    void window.meetingRecorder.noteTemplates().then(setTemplates).catch(() => setTemplates([]))
  }, [settings.customTemplates])

  const builtIns = templates.filter((template) => !template.custom)
  const custom = templates.filter((template) => template.custom)

  const startNew = (from?: NoteTemplateInfo) =>
    setEditing({
      isNew: true,
      draft: { id: newTemplateId(), name: from ? `${from.label} (copy)`.slice(0, 40) : "", instructions: from?.instructions ?? "", sections: from?.sections ?? [] },
      sectionsText: (from?.sections ?? []).join("\n"),
    })

  const startEdit = (template: NoteTemplateInfo) =>
    setEditing({
      isNew: false,
      draft: { id: template.id, name: template.label, instructions: template.instructions ?? "", sections: template.sections },
      sectionsText: template.sections.join("\n"),
    })

  const commit = async () => {
    if (!editing) return
    const draft = { ...editing.draft, name: editing.draft.name.trim(), sections: sectionsFromText(editing.sectionsText) }
    if (await save({ customTemplates: { ...customTemplateMap(settings.customTemplates), [draft.id]: draft } })) setEditing(null)
  }

  const remove = async (template: NoteTemplateInfo) => {
    const next = customTemplateMap(settings.customTemplates)
    delete next[template.id]
    await save({ customTemplates: next })
    setRemoving(null)
  }

  const editingRow = (id: string) => editing && !editing.isNew && editing.draft.id === id

  return (
    <>
      <header className="flex flex-col gap-1.5 pb-6">
        <h1 className="text-[20px] font-semibold tracking-[-0.015em]">Note templates</h1>
        <p className="max-w-[60ch] text-[13px] leading-5 text-muted-foreground">
          A template tells the AI what to pay attention to and which sections to add to a call's notes. Pick one under AI notes, or for a single call from the live notes. Your templates sync to your other computers when Sync is on.
        </p>
      </header>
      <FieldGroup>
        <Field>
          <FieldLabel>Your templates</FieldLabel>
          <ItemGroup className="border-t border-border">
            {custom.map((template) =>
              editingRow(template.id) && editing ? (
                <TemplateEditor key={template.id} editing={editing} onChange={setEditing} onSave={() => void commit()} onCancel={() => setEditing(null)} />
              ) : (
                <Item key={template.id} className="rounded-none border-0 border-b border-border py-3 pr-0 pl-5">
                  <ItemContent className="gap-1">
                    <ItemTitle className="text-[14px]">{template.label}</ItemTitle>
                    <ItemDescription className="text-[12px]">{summary(template)}</ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Button size="sm" variant="secondary" disabled={Boolean(editing)} onClick={() => startEdit(template)}>
                      Edit
                    </Button>
                    <Button size="sm" variant="ghost" disabled={Boolean(editing)} onClick={() => setRemoving(template)}>
                      Remove
                    </Button>
                  </ItemActions>
                </Item>
              ),
            )}
            {editing?.isNew ? (
              <TemplateEditor editing={editing} onChange={setEditing} onSave={() => void commit()} onCancel={() => setEditing(null)} />
            ) : (
              <Item className="rounded-none border-0 border-b border-border py-3 pr-0 pl-5">
                <ItemContent>
                  <ItemDescription className="text-[13px]">
                    {custom.length ? "Add another kind of call" : "None yet. Make one for a kind of call you have often, or duplicate a built-in one below."}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button size="sm" variant="secondary" disabled={Boolean(editing)} onClick={() => startNew()}>
                    New template
                  </Button>
                </ItemActions>
              </Item>
            )}
          </ItemGroup>
        </Field>
        <Field>
          <FieldLabel>Built in</FieldLabel>
          <ItemGroup className="border-t border-border">
            {builtIns.map((template) => (
              <Item key={template.id} className="rounded-none border-0 border-b border-border py-3 pr-0 pl-5">
                <ItemContent className="gap-1">
                  <ItemTitle className="text-[14px]">{template.label}</ItemTitle>
                  <ItemDescription className="text-[12px]">{summary(template)}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button size="sm" variant="ghost" disabled={Boolean(editing)} onClick={() => startNew(template)}>
                    Duplicate
                  </Button>
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        </Field>
      </FieldGroup>
      <AlertDialog open={Boolean(removing)} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.label}?</AlertDialogTitle>
            <AlertDialogDescription>
              Notes already written with it stay as they are. Calls set to use it get the General template instead. It's removed from your other computers too.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => removing && void remove(removing)}>
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
