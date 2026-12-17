import { useEffect, useRef, useState } from "react"
import { HugeiconsIcon } from "@hugeicons/react"
import { Mic01Icon, Note01Icon, RecordIcon, StopIcon } from "@hugeicons/core-free-icons"

import { Kbd } from "@/components/ui/kbd"
import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"

type Edge = "left" | "right" | "bottom" | "drag"
type DockState = { dictation: "idle" | "listening" | "transcribing"; recording: boolean; hotkey: string; edge: Edge; canRecord?: boolean }
type Action = "dictate" | "record" | "notes"

const CLOSE_DELAY_MS = 350
const DRAG_THRESHOLD_PX = 5

// The handle at rest, the toolbar on hover. Bone at rest, rec red while a meeting records, so the
// edge of the screen says whether Ember is listening to a call.
export function Dock() {
  const [state, setState] = useState<DockState>({ dictation: "idle", recording: false, hotkey: "", edge: "right" })
  const [open, setOpen] = useState(false)
  const [hint, setHint] = useState<Action | null>(null)
  const closeTimer = useRef<number | undefined>(undefined)
  const press = useRef<{ x: number; y: number; dragging: boolean } | null>(null)

  useEffect(() => {
    window.dock.onState((next) => setState(next as DockState))
  }, [])

  const dragging = state.edge === "drag"
  const vertical = state.edge !== "bottom"
  const active = state.dictation !== "idle"
  const shown = open || dragging
  const actions: Action[] = state.canRecord === false ? ["dictate", "notes"] : ["dictate", "record", "notes"]
  // 32 px buttons, 4 px apart, inside 6 px of padding.
  const length = 12 + 32 * actions.length + 4 * (actions.length - 1)

  const enter = () => {
    window.clearTimeout(closeTimer.current)
    window.dock.setInteractive(true)
    setOpen(true)
  }
  const leave = () => {
    if (press.current) return
    window.dock.setInteractive(false)
    closeTimer.current = window.setTimeout(() => {
      setOpen(false)
      setHint(null)
    }, CLOSE_DELAY_MS)
  }

  const onPointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    press.current = { x: event.screenX, y: event.screenY, dragging: false }
  }
  const onPointerMove = (event: React.PointerEvent) => {
    const current = press.current
    if (!current || current.dragging) return
    if (Math.hypot(event.screenX - current.x, event.screenY - current.y) < DRAG_THRESHOLD_PX) return
    current.dragging = true
    setHint(null)
    window.dock.dragStart()
  }
  const onPointerUp = (event: React.PointerEvent) => {
    const current = press.current
    press.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    if (current?.dragging) {
      window.dock.dragEnd()
      setOpen(false)
      return
    }
    const action = (event.target as HTMLElement).closest<HTMLElement>("[data-action]")?.dataset.action as Action | undefined
    if (action) window.dock.action(action)
  }

  const align =
    state.edge === "left"
      ? "items-center justify-start pl-1.5"
      : state.edge === "right"
        ? "items-center justify-end pr-1.5"
        : state.edge === "bottom"
          ? "flex-col items-center justify-end pb-1.5"
          : "items-center justify-center"

  return (
    <div className={cn("flex h-full w-full select-none", align)}>
      <div
        className={cn("relative flex items-center justify-center", vertical ? "h-[136px] w-[56px]" : "h-[56px] w-[136px]", dragging && "cursor-grabbing")}
        onPointerEnter={enter}
        onPointerLeave={leave}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      >
        {dragging ? (
          <span className="flex size-10 items-center justify-center rounded-full border border-white/10 bg-background/95 text-foreground shadow-[0_8px_24px_rgb(0_0_0/0.35)]">
            <HugeiconsIcon icon={Mic01Icon} className="size-[18px]" strokeWidth={1.8} />
          </span>
        ) : (
          <div
            role="toolbar"
            aria-label="Ember"
            aria-orientation={vertical ? "vertical" : "horizontal"}
            style={shown ? (vertical ? { height: length } : { width: length }) : undefined}
            className={cn(
              "flex items-center overflow-hidden border transition-[width,height,background-color,border-color,box-shadow] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
              vertical ? "flex-col" : "flex-row",
              shown
                ? cn("gap-1 rounded-[22px] border-white/10 bg-background/95 p-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.35)]", vertical ? "w-11" : "h-11")
                : cn(
                    "rounded-full border-transparent",
                    vertical ? "h-11 w-[5px]" : "h-[5px] w-11",
                    state.recording ? "bg-rec" : active ? "bg-live" : "bg-foreground/35",
                  ),
            )}
          >
            {shown ? (
              <>
                <DockButton action="dictate" label="Dictate" onHint={setHint} active={active}>
                  {state.dictation === "transcribing" ? (
                    <Spinner className="size-4 text-foreground/80" />
                  ) : (
                    <HugeiconsIcon icon={Mic01Icon} className={cn("size-[18px]", active && "text-live")} strokeWidth={1.8} />
                  )}
                </DockButton>
                {actions.includes("record") ? (
                  <DockButton action="record" label={state.recording ? "Stop recording" : "Record meeting"} onHint={setHint} active={state.recording}>
                    <HugeiconsIcon icon={state.recording ? StopIcon : RecordIcon} className="size-[18px] text-rec" strokeWidth={1.8} />
                  </DockButton>
                ) : null}
                <DockButton action="notes" label="Open notes" onHint={setHint}>
                  <HugeiconsIcon icon={Note01Icon} className="size-[18px]" strokeWidth={1.8} />
                </DockButton>
              </>
            ) : null}
          </div>
        )}
        {shown && hint && !dragging ? <Hint edge={state.edge} action={hint} state={state} index={actions.indexOf(hint)} length={length} /> : null}
      </div>
    </div>
  )
}

function DockButton({
  action,
  label,
  active = false,
  onHint,
  children,
}: {
  action: Action
  label: string
  active?: boolean
  onHint: (action: Action | null) => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      data-action={action}
      aria-label={label}
      aria-pressed={action === "notes" ? undefined : active}
      onPointerEnter={() => onHint(action)}
      onPointerLeave={() => onHint(null)}
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-full text-foreground/85 outline-none transition-colors duration-100 hover:bg-white/[0.08] hover:text-foreground focus-visible:ring-1 focus-visible:ring-foreground/40",
        active && action === "dictate" && "bg-live/15 hover:bg-live/20",
        active && action === "record" && "bg-rec/15 hover:bg-rec/20",
      )}
    >
      {children}
    </button>
  )
}

// Beside the button it's about, on the side away from the screen edge.
function Hint({ edge, action, state, index, length }: { edge: Edge; action: Action; state: DockState; index: number; length: number }) {
  const text =
    action === "dictate"
      ? state.dictation === "listening"
        ? "Stop and type"
        : "Dictate"
      : action === "record"
        ? state.recording
          ? "Stop recording"
          : "Record meeting"
        : "Open notes"
  // Buttons are 32 px with a 4 px gap, inside 6 px of padding: the centre of button i is 22 + 36i.
  const offset = 22 + 36 * index - length / 2
  const place =
    edge === "right"
      ? { right: "calc(100% + 2px)", top: `calc(50% + ${offset}px)`, transform: "translateY(-50%)" }
      : edge === "left"
        ? { left: "calc(100% + 2px)", top: `calc(50% + ${offset}px)`, transform: "translateY(-50%)" }
        : { bottom: "calc(100% + 2px)", left: `calc(50% + ${offset}px)`, transform: "translateX(-50%)" }
  return (
    <div
      role="tooltip"
      style={place}
      className="pointer-events-none absolute flex h-7 items-center gap-1.5 rounded-md border border-white/10 bg-background/95 px-2 text-[12px] font-medium whitespace-nowrap text-foreground shadow-[0_8px_24px_rgb(0_0_0/0.35)]"
    >
      {text}
      {action === "dictate" && state.dictation === "idle" && state.hotkey ? <Kbd className="h-[18px] bg-white/[0.08] text-[11px] text-muted-foreground">{state.hotkey}</Kbd> : null}
    </div>
  )
}

// Where the dock can go, shown while it's dragged: dashed outlines, the nearest one solid.
export function Zones() {
  const [active, setActive] = useState<string>("")
  useEffect(() => {
    window.dock.onZones((state) => setActive(state.active))
  }, [])
  const zones = [
    { edge: "left", className: "left-1.5 top-1/2 -translate-y-1/2", width: 44, height: 124 },
    { edge: "right", className: "right-1.5 top-1/2 -translate-y-1/2", width: 44, height: 124 },
    { edge: "bottom", className: "bottom-1.5 left-1/2 -translate-x-1/2", width: 124, height: 44 },
  ]
  return (
    <div className="relative h-full w-full">
      {zones.map((zone) => {
        const on = zone.edge === active
        return (
          <svg key={zone.edge} aria-hidden width={zone.width} height={zone.height} className={cn("absolute transition-opacity duration-150", zone.className)}>
            <rect
              x={1}
              y={1}
              width={zone.width - 2}
              height={zone.height - 2}
              rx={21}
              className={on ? "fill-background/70 stroke-foreground/80" : "fill-background/40 stroke-foreground/35"}
              strokeWidth={on ? 2 : 1}
              strokeDasharray={on ? undefined : "6 4"}
            />
          </svg>
        )
      })}
    </div>
  )
}
