import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CONTENT_POLICY_PRESET,
  PdfProviders,
  Viewport,
  stageImage,
  useBlockDelete,
  useCurrentPageId,
  useDocumentSaving,
  useFormFilling,
  useHotkeys,
  useInteractionTool,
  useLoadPdf,
  usePages,
  useScrollToBlock,
  useScrollToPage,
  useSetInteractionMode,
  useStampAnnotationCreate,
  useUndoRedo,
  useViewportAutoFitScale,
  useViewportFitScale,
  useViewportScale,
  useWidgetValue,
  useWidgets,
  type FillableWidget,
  type Widget,
} from '@sdk-pdf/react'
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  MousePointer2,
  Pencil,
  Redo2,
  Type,
  Undo2,
  ZoomIn,
  ZoomOut,
  Maximize2,
} from 'lucide-react'
import type { FormValues, Template, TemplateField } from '@/types/template'
import { decodeSignatureValue, isSignatureField, isSignatureValue } from '@/lib/signature'

// Same fallback as pdf-fill.ts: a signature image may grow to 3× the height
// of its widget, because Romanian signature slots are thin underlines.
const SIGNATURE_DEFAULT_HEIGHT_MULTIPLIER = 3

export type SdkSaver = () => Promise<Uint8Array>

export interface SdkWorkspaceProps {
  licenseKey: string
  template: Template
  pdfBytes: ArrayBuffer
  values: FormValues
  onFieldChange: (name: string, value: unknown) => void
  // Hands the page a function that returns the edited PDF bytes, so the
  // form's download button (outside this React root) can save through the SDK.
  registerSaver: (saver: SdkSaver | null) => void
  // The form field the user last focused. `seq` changes on every focus, so
  // focusing the same field again scrolls back to it after the user scrolled
  // away.
  focusedField?: FocusedField | null
}

export interface FocusedField {
  name: string
  seq: number
}

const SDK_THEME = { viewportPadding: 16 }
const INITIAL_TOOL = { type: 'textSelect' } as const

export default function SdkWorkspace(props: SdkWorkspaceProps) {
  // PdfProviders re-renders everything when a prop identity changes, so the
  // config is memoized. Changing licenseKey reloads the SDK.
  const config = useMemo(
    () => ({
      licenseKey: props.licenseKey,
      theme: SDK_THEME,
      initialInteractionTool: INITIAL_TOOL,
      initialContentPolicy: CONTENT_POLICY_PRESET.PDF_VIEWER,
    }),
    [props.licenseKey],
  )
  return (
    <PdfProviders {...config}>
      <DocumentLoader {...props} />
    </PdfProviders>
  )
}

function DocumentLoader(props: SdkWorkspaceProps) {
  const { pdfBytes } = props
  const [loadState, loadPdf] = useLoadPdf()
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setError(null)
    // Copy: the SDK may hand the same buffer back on save, and the page keeps
    // using `pdfBytes` for the "original" download.
    loadPdf(new Uint8Array(pdfBytes.slice(0))).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : 'Nu s-a putut deschide PDF-ul.')
    })
  }, [pdfBytes, loadPdf])

  if (error) {
    return <p role="alert" className="p-4 text-sm text-red-600 dark:text-red-400">{error}</p>
  }
  if (loadState.status !== 'ready') {
    return (
      <div className="h-full flex items-center justify-center gap-2 text-sm text-gray-500 dark:text-gray-400">
        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
        Se încarcă editorul PDF...
      </div>
    )
  }
  return <ReadyWorkspace {...props} />
}

function ReadyWorkspace(props: SdkWorkspaceProps) {
  useViewportAutoFitScale('width')
  const { prepareDocument } = useDocumentSaving()
  const { registerSaver } = props

  useEffect(() => {
    registerSaver(() => prepareDocument())
    return () => registerSaver(null)
  }, [prepareDocument, registerSaver])

  return (
    <div className="h-full flex flex-col">
      <Toolbar />
      <div className="relative flex-1 min-h-0 bg-gray-100 dark:bg-gray-800">
        <Viewport />
      </div>
      <FieldSync {...props} />
      <SignatureSync {...props} />
      <FollowFocusedField focusedField={props.focusedField} />
    </div>
  )
}

// --- Toolbar --------------------------------------------------------------

type Mode = 'fill' | 'edit' | 'addText'

function Toolbar() {
  const [scale, , animateScale] = useViewportScale()
  const getFitScale = useViewportFitScale()
  const pages = usePages()
  const currentPageId = useCurrentPageId()
  const scrollToPage = useScrollToPage()
  const { undo, redo, canUndo, canRedo } = useUndoRedo()
  const setInteractionMode = useSetInteractionMode()
  const tool = useInteractionTool()
  const [policy, setPolicy] = useState<'fill' | 'edit'>('fill')

  const hotkeys = useMemo(() => ({ 'Mod-z': undo, 'Shift-Mod-z': redo }), [undo, redo])
  useHotkeys(hotkeys)

  // After "add text" places a paragraph the SDK switches back to the select
  // tool on its own; derive the active mode from the tool so the buttons follow.
  const mode: Mode = tool.type === 'addText' ? 'addText' : policy

  function setMode(next: Mode) {
    if (next === 'fill') {
      setPolicy('fill')
      setInteractionMode({ type: 'textSelect' }, CONTENT_POLICY_PRESET.PDF_VIEWER)
    } else if (next === 'edit') {
      setPolicy('edit')
      setInteractionMode({ type: 'select' }, CONTENT_POLICY_PRESET.PDF_EDITOR)
    } else {
      setPolicy('edit')
      setInteractionMode({ type: 'addText' }, CONTENT_POLICY_PRESET.PDF_EDITOR)
    }
  }

  const pageIndex = Math.max(0, pages.findIndex((p) => p.id === currentPageId))
  const goTo = (i: number) => {
    const page = pages[i]
    if (page) scrollToPage(page.id)
  }

  const btn =
    'inline-flex items-center justify-center gap-1.5 h-8 min-w-8 px-2 rounded text-xs text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors'
  const active = 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300'

  return (
    <div className="flex flex-wrap items-center gap-1 px-2 py-1.5 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900">
      <div className="flex items-center gap-1" role="group" aria-label="Mod">
        <button type="button" className={`${btn} ${mode === 'fill' ? active : ''}`} aria-pressed={mode === 'fill'} onClick={() => setMode('fill')} title="Completează câmpurile formularului">
          <MousePointer2 className="w-4 h-4" aria-hidden="true" />
          Completare
        </button>
        <button type="button" className={`${btn} ${mode === 'edit' ? active : ''}`} aria-pressed={mode === 'edit'} onClick={() => setMode('edit')} title="Mută, redimensionează și editează conținutul">
          <Pencil className="w-4 h-4" aria-hidden="true" />
          Editare
        </button>
        <button type="button" className={`${btn} ${mode === 'addText' ? active : ''}`} aria-pressed={mode === 'addText'} onClick={() => setMode('addText')} title="Click pe pagină pentru a adăuga text">
          <Type className="w-4 h-4" aria-hidden="true" />
          Text
        </button>
      </div>

      <span className="w-px h-5 bg-gray-200 dark:bg-gray-700 mx-1" aria-hidden="true" />

      <button type="button" className={btn} onClick={undo} disabled={!canUndo} aria-label="Anulează" title="Anulează (Ctrl/⌘+Z)">
        <Undo2 className="w-4 h-4" aria-hidden="true" />
      </button>
      <button type="button" className={btn} onClick={redo} disabled={!canRedo} aria-label="Refă" title="Refă (Shift+Ctrl/⌘+Z)">
        <Redo2 className="w-4 h-4" aria-hidden="true" />
      </button>

      <span className="w-px h-5 bg-gray-200 dark:bg-gray-700 mx-1" aria-hidden="true" />

      <button type="button" className={btn} onClick={() => goTo(pageIndex - 1)} disabled={pageIndex <= 0} aria-label="Pagina anterioară">
        <ChevronLeft className="w-4 h-4" aria-hidden="true" />
      </button>
      <span className="text-xs tabular-nums text-gray-500 dark:text-gray-400 px-1">
        {pages.length ? `${pageIndex + 1} / ${pages.length}` : '–'}
      </span>
      <button type="button" className={btn} onClick={() => goTo(pageIndex + 1)} disabled={pageIndex >= pages.length - 1} aria-label="Pagina următoare">
        <ChevronRight className="w-4 h-4" aria-hidden="true" />
      </button>

      <span className="w-px h-5 bg-gray-200 dark:bg-gray-700 mx-1" aria-hidden="true" />

      <button type="button" className={btn} onClick={() => void animateScale(scale / 1.25)} aria-label="Micșorează">
        <ZoomOut className="w-4 h-4" aria-hidden="true" />
      </button>
      <span className="text-xs tabular-nums text-gray-500 dark:text-gray-400 w-11 text-center">{Math.round(scale * 100)}%</span>
      <button type="button" className={btn} onClick={() => void animateScale(scale * 1.25)} aria-label="Mărește">
        <ZoomIn className="w-4 h-4" aria-hidden="true" />
      </button>
      <button type="button" className={btn} onClick={() => void animateScale(getFitScale().fitWidthScale)} aria-label="Potrivește pe lățime" title="Potrivește pe lățime">
        <Maximize2 className="w-4 h-4" aria-hidden="true" />
      </button>
    </div>
  )
}

// --- Form <-> PDF field sync ----------------------------------------------

function isFillable(w: Widget): w is FillableWidget {
  return (
    w.widgetType === 'text' ||
    w.widgetType === 'choice' ||
    w.widgetType === 'multiChoice' ||
    w.widgetType === 'checkbox' ||
    w.widgetType === 'radio'
  )
}

function useSyncableFields(template: Template) {
  return useMemo(() => {
    const map = new Map<string, TemplateField>()
    for (const f of template.fields) {
      if (f.hidden || isSignatureField(f)) continue
      map.set(f.pdfFieldName, f)
    }
    return map
  }, [template])
}

// What a widget should show for a form value. `undefined` = leave the widget
// alone (the user hasn't touched this field in the form yet).
function desiredWidgetValue(w: FillableWidget, v: unknown): string | boolean | undefined {
  if (v === undefined || v === null) return undefined
  switch (w.widgetType) {
    case 'text':
    case 'choice':
      return String(v)
    case 'checkbox':
      return v === true || v === 'true'
    case 'radio':
      return v !== '' && String(v) === w.checkedValue
    default:
      return undefined
  }
}

// Keeps the side form and the PDF widgets in step, both ways:
// - form -> PDF: when a form value changes, fill every widget of that field;
// - PDF -> form: when the user types or clicks in the PDF (or undoes), report
//   the new value back to the form.
// `lastSynced` remembers the value each side last agreed on, so a change only
// travels from the side that made it and never echoes back over fresh typing.
function FieldSync({ template, values, onFieldChange }: SdkWorkspaceProps) {
  const { widgets, isLoaded } = useWidgets()
  const { getValue, setValue } = useFormFilling()
  const fields = useSyncableFields(template)
  const lastSynced = useRef(new Map<string, unknown>())

  const fillable = useMemo(
    () => widgets.filter((w): w is FillableWidget => isFillable(w) && fields.has(w.fieldName)),
    [widgets, fields],
  )

  useEffect(() => {
    if (!isLoaded) return
    for (const [name] of fields) {
      const v = values[name]
      if (lastSynced.current.has(name) && Object.is(lastSynced.current.get(name), v)) continue
      lastSynced.current.set(name, v)
      for (const w of fillable) {
        if (w.fieldName !== name) continue
        const desired = desiredWidgetValue(w, v)
        if (desired === undefined) continue
        try {
          if (getValue(w) !== desired) setValue(w, desired as never)
        } catch (err) {
          console.warn('[sdk sync] cannot fill', name, err)
        }
      }
    }
  }, [values, fillable, fields, isLoaded, getValue, setValue])

  const handleWidgetChange = (w: FillableWidget, value: unknown) => {
    const field = fields.get(w.fieldName)
    if (!field) return
    let next: unknown
    switch (w.widgetType) {
      case 'text':
      case 'choice':
        next = value
        break
      case 'checkbox':
        next = value === true
        break
      case 'radio':
        if (value === true) next = w.checkedValue
        else if (values[field.pdfFieldName] === w.checkedValue) next = ''
        else return
        break
      default:
        return
    }
    if (Object.is(values[field.pdfFieldName], next)) return
    lastSynced.current.set(field.pdfFieldName, next)
    onFieldChange(field.pdfFieldName, next)
  }

  return (
    <>
      {fillable.map((w) => (
        <WidgetWatcher key={w.id} widget={w} onChange={handleWidgetChange} />
      ))}
    </>
  )
}

function WidgetWatcher({ widget, onChange }: { widget: FillableWidget; onChange: (w: FillableWidget, v: unknown) => void }) {
  const [value] = useWidgetValue(widget)
  const first = useRef(true)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  useEffect(() => {
    // The first value is what the PDF already holds; only report changes.
    if (first.current) {
      first.current = false
      return
    }
    onChangeRef.current(widget, value)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])
  return null
}

// --- Follow the focused form field ----------------------------------------

// When the user focuses a field in the side form, scroll the PDF to that
// field's widget, so its value is visible while they type, even when it sits
// on another page. 'nearest' leaves the view alone if the widget is already
// on screen.
function FollowFocusedField({ focusedField }: { focusedField?: FocusedField | null }) {
  const { widgets } = useWidgets()
  const scrollToBlock = useScrollToBlock()
  const widgetsRef = useRef(widgets)
  widgetsRef.current = widgets

  useEffect(() => {
    if (!focusedField) return
    const widget = widgetsRef.current.find((w) => w.fieldName === focusedField.name)
    if (!widget) return
    try {
      scrollToBlock(widget.id, { behavior: 'smooth', vertical: 'nearest', horizontal: 'nearest' })
    } catch (err) {
      console.warn('[sdk focus] cannot scroll to', focusedField.name, err)
    }
  }, [focusedField, scrollToBlock])

  return null
}

// --- Signatures -----------------------------------------------------------

// Signature values are image data URLs (see lib/signature.ts). The SDK shows
// each one as a stamp annotation over the field's widget, or at the explicit
// placement saved in the value. In "Editare" mode the stamp can be moved and
// resized directly on the page.
function SignatureSync({ template, values }: SdkWorkspaceProps) {
  const { widgets, isLoaded } = useWidgets()
  const pages = usePages()
  const createStamp = useStampAnnotationCreate()
  const deleteBlocks = useBlockDelete()
  const placed = useRef(new Map<string, { key: string; blockId?: string }>())

  const signatureFields = useMemo(
    () => template.fields.filter((f) => !f.hidden && isSignatureField(f)),
    [template],
  )

  useEffect(() => {
    if (!isLoaded) return
    for (const field of signatureFields) {
      const name = field.pdfFieldName
      const raw = values[name]
      const key = isSignatureValue(raw) ? raw : ''
      const prev = placed.current.get(name)
      if ((prev?.key ?? '') === key) continue
      // Record the new key at once, so an overlapping run doesn't place twice.
      const entry: { key: string; blockId?: string } = { key }
      placed.current.set(name, entry)
      if (prev?.blockId) deleteBlocks([prev.blockId])
      if (!key) continue

      void (async () => {
        const decoded = decodeSignatureValue(key)
        if (!decoded) return
        const blob = new Blob([decoded.bytes as BlobPart], { type: decoded.kind === 'png' ? 'image/png' : 'image/jpeg' })
        const image = await stageImage(blob)

        let target: { pageId: string; x: number; y: number; width?: number; height: number } | null = null
        const p = decoded.placement
        if (p && pages[p.pageIndex]) {
          target = { pageId: pages[p.pageIndex].id, x: p.x, y: p.y, width: p.width, height: p.height }
        } else {
          const widget = widgets.find((w) => w.fieldName === name)
          if (widget) {
            const mult = decoded.heightMultiplier ?? SIGNATURE_DEFAULT_HEIGHT_MULTIPLIER
            target = { pageId: widget.pageId, x: widget.x, y: widget.y, height: widget.height * mult }
          }
        }
        if (!target) return
        const block = await createStamp({ ...target, image })
        // A newer value may have replaced this one while the image staged.
        if (placed.current.get(name) === entry) entry.blockId = block.id
        else deleteBlocks([block.id])
      })().catch((err) => console.warn('[sdk signature]', name, err))
    }
  }, [values, signatureFields, isLoaded, widgets, pages, createStamp, deleteBlocks])

  return null
}
