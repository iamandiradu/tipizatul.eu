import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams, useSearchParams, Link } from 'react-router-dom'
import { useForm, type Resolver } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { ArrowLeftRight, ChevronRight, Download, Loader2, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { fetchTemplate } from '@/lib/firestore'
import { fetchPdfFromDrive } from '@/lib/drive'
import { triggerPdfDownload } from '@/lib/pdf-fill'
import { buildZodSchema } from '@/lib/schema-builder'
import { useDocumentMeta } from '@/lib/useDocumentMeta'
import { NO_ORG, templateCounty } from '@/lib/template-grouping'
import { useSessionStore } from '@/stores/sessionStore'
import FormField from '@/components/FormField'
import AccuracyBadge from '@/components/AccuracyBadge'
import IsolatedRoot from '@/components/pdf-sdk/IsolatedRoot'
import SdkWorkspace, { type FocusedField, type SdkSaver } from '@/components/pdf-sdk/SdkWorkspace'
import type { Template, FormValues } from '@/types/template'

const LICENSE_KEY = (import.meta.env.VITE_PDFSDK_LICENSE_KEY as string | undefined)?.trim() ?? ''

// Secondary fill page: the same form as FillPage, with the PDF shown in the
// PDFSDK.net editor (@sdk-pdf/react) instead of the pdf.js preview. Values
// sync both ways between the side form and the PDF widgets, and the download
// is saved by the SDK. The classic page stays the default; this one is
// reached from its "Editor PDF experimental" button. Its license covers a
// limited number of documents a month, so it is never the default.
export default function SdkFillPage() {
  const { id } = useParams<{ id: string }>()
  const [searchParams] = useSearchParams()
  const [template, setTemplate] = useState<Template | null>(null)
  const [pdfBytes, setPdfBytes] = useState<ArrayBuffer | null>(null)
  const [notFound, setNotFound] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [downloadingOriginal, setDownloadingOriginal] = useState(false)
  const [pdfOnly, setPdfOnly] = useState(false)
  const [sdkReady, setSdkReady] = useState(false)
  const [focusedField, setFocusedField] = useState<FocusedField | null>(null)
  const saverRef = useRef<SdkSaver | null>(null)

  const { formDraft, setFormDraft } = useSessionStore()
  // Shares the draft with the classic page, so switching viewers keeps values.
  const savedValues = formDraft !== null && formDraft.templateId === id ? formDraft.values : undefined

  useEffect(() => {
    if (!id) return
    fetchTemplate(id)
      .then(async (tmpl) => {
        if (!tmpl || tmpl.archived) {
          setNotFound(true)
          return
        }
        setTemplate(tmpl)
        try {
          setPdfBytes(await fetchPdfFromDrive(tmpl.driveFileId))
        } catch (err) {
          setLoadError(err instanceof Error ? err.message : 'Nu s-a putut încărca PDF-ul.')
        }
      })
      .catch(() => setNotFound(true))
  }, [id])

  useDocumentMeta({
    title: template ? `${template.name} — editor PDF SDK` : 'Formular tipizat',
    description: 'Completați formularul în editorul PDF SDK.',
    canonical: id ? `https://tipizatul.eu/fill/${id}` : undefined,
    // The classic /fill/:id page is the canonical, indexable one.
    noindex: true,
  })

  const zodSchema = template ? buildZodSchema(template) : null
  const {
    register,
    handleSubmit,
    watch,
    setValue,
    formState: { errors },
  } = useForm<FormValues>({
    resolver: zodSchema ? (zodResolver(zodSchema) as Resolver<FormValues>) : undefined,
    defaultValues: savedValues as FormValues | undefined,
    mode: 'onBlur',
  })

  // Same ?institution= deep-link prefill as the classic page.
  useEffect(() => {
    if (!template) return
    const institution = searchParams.get('institution')
    if (!institution) return
    if (!template.fields.some((f) => f.pdfFieldName === 'institutie')) return
    if (savedValues && (savedValues as FormValues)['institutie']) return
    setValue('institutie', institution, { shouldDirty: true, shouldValidate: false })
  }, [template, searchParams, savedValues, setValue])

  useEffect(() => {
    if (!id || !template) return
    const subscription = watch((values) => {
      setFormDraft({ templateId: id, values: values as FormValues })
    })
    return () => subscription.unsubscribe()
  }, [id, template, watch, setFormDraft])

  const registerSaver = useCallback((saver: SdkSaver | null) => {
    saverRef.current = saver
    setSdkReady(saver !== null)
  }, [])

  const onFieldChange = useCallback(
    (name: string, value: unknown) => setValue(name, value as never, { shouldDirty: true, shouldValidate: false }),
    [setValue],
  )

  const values = watch()

  if (notFound) {
    return (
      <div className="text-center py-16">
        <p className="text-gray-500">Formularul nu a fost găsit.</p>
        <Link to="/proceduri" className="text-blue-600 hover:underline text-sm mt-2 block">
          ← Înapoi la proceduri
        </Link>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="text-center py-16">
        <p className="text-red-500 dark:text-red-400 font-medium mb-1">Nu s-a putut încărca formularul.</p>
        <p className="text-sm text-gray-400 dark:text-gray-500 mb-4 font-mono">{loadError}</p>
        <Link to="/proceduri" className="text-blue-600 hover:underline text-sm">
          ← Înapoi la proceduri
        </Link>
      </div>
    )
  }

  if (!template || !pdfBytes) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-sm text-gray-500 dark:text-gray-400">
        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
        Se încarcă formularul...
      </div>
    )
  }

  const visibleFields = template.fields
    .filter((f) => !f.hidden)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  const groups = visibleFields.reduce<Record<string, typeof visibleFields>>((acc, f) => {
    const g = f.group || 'General'
    if (!acc[g]) acc[g] = []
    acc[g].push(f)
    return acc
  }, {})

  async function onSubmit() {
    if (!template) return
    const save = saverRef.current
    if (!save) {
      setExportError('Editorul PDF nu este încă pregătit.')
      return
    }
    setExporting(true)
    setExportError(null)
    try {
      const bytes = await save()
      triggerPdfDownload(bytes, `${template.name}.pdf`)
      setFormDraft(null)
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Eroare la generarea PDF-ului.')
    } finally {
      setExporting(false)
    }
  }

  async function downloadOriginal() {
    if (!template || !pdfBytes) return
    const fileName = `${template.name} (necompletat).pdf`
    if (!template.originalDriveFileId) {
      triggerPdfDownload(pdfBytes, fileName)
      return
    }
    setDownloadingOriginal(true)
    setExportError(null)
    try {
      triggerPdfDownload(await fetchPdfFromDrive(template.originalDriveFileId), fileName)
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Nu s-a putut descărca PDF-ul original.')
    } finally {
      setDownloadingOriginal(false)
    }
  }

  return (
    <div>
      <nav aria-label="Breadcrumb" className="mb-3">
        <ol className="flex flex-wrap items-center gap-y-1 text-sm">
          <li>
            <Link
              to={template.procedureId ? `/procedura/${template.procedureId}` : '/proceduri'}
              className="inline-flex items-center px-1.5 py-0.5 -ml-1.5 rounded text-gray-500 dark:text-gray-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-gray-100 dark:hover:bg-gray-800/60 transition-colors"
            >
              {template.procedureId ? 'Procedură' : 'Proceduri'}
            </Link>
          </li>
          <li aria-hidden="true" className="text-gray-300 dark:text-gray-700 flex items-center">
            <ChevronRight className="w-4 h-4 mx-0.5" />
          </li>
          <li className="px-1.5 py-0.5 text-gray-500 dark:text-gray-400 break-words">{templateCounty(template)}</li>
          <li aria-hidden="true" className="text-gray-300 dark:text-gray-700 flex items-center">
            <ChevronRight className="w-4 h-4 mx-0.5" />
          </li>
          <li className="px-1.5 py-0.5 text-gray-800 dark:text-gray-200 font-medium break-words">
            {template.organization || NO_ORG}
          </li>
        </ol>
      </nav>

      <div className="flex items-center flex-wrap gap-2 mb-3">
        <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{template.name}</h1>
        <span className="text-xs bg-violet-100 dark:bg-violet-950/50 text-violet-700 dark:text-violet-300 px-2 py-0.5 rounded-full">
          Editor PDF experimental
        </span>
        <Link
          to={`/fill/${template.id}${searchParams.toString() ? `?${searchParams}` : ''}`}
          className="ml-auto inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-md border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
        >
          <ArrowLeftRight className="w-3.5 h-3.5" aria-hidden="true" />
          Vizualizator clasic
        </Link>
      </div>

      <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">
        Editor experimental, disponibil pentru un număr limitat de deschideri pe lună. Vizualizatorul clasic rămâne
        varianta principală.
      </p>

      <AccuracyBadge template={template} variant="full" className="mb-6" />

      <div className={pdfOnly ? '' : 'lg:grid lg:grid-cols-[minmax(360px,520px)_minmax(0,1fr)] lg:gap-8 lg:items-start'}>
        <div className={pdfOnly ? 'lg:hidden' : ''}>
          <form
            onSubmit={handleSubmit(onSubmit)}
            noValidate
            // React's onFocus bubbles, so one handler covers every field. The
            // input's name is the PDF field name (react-hook-form register).
            onFocus={(e) => {
              const target = e.target as EventTarget
              const name =
                target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement
                  ? target.name
                  : ''
              if (name) setFocusedField((prev) => ({ name, seq: (prev?.seq ?? 0) + 1 }))
            }}
          >
            {Object.entries(groups).map(([groupName, fields]) => (
              <section key={groupName} className="mb-6">
                {Object.keys(groups).length > 1 && (
                  <h2 className="text-sm font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-3 pb-1 border-b border-gray-100 dark:border-gray-800">
                    {groupName}
                  </h2>
                )}
                <div className="space-y-4">
                  {fields.map((f) => (
                    <FormField
                      key={f.pdfFieldName}
                      field={f}
                      register={register as Parameters<typeof FormField>[0]['register']}
                      errors={errors as Parameters<typeof FormField>[0]['errors']}
                      setValue={setValue as Parameters<typeof FormField>[0]['setValue']}
                      watch={watch as Parameters<typeof FormField>[0]['watch']}
                    />
                  ))}
                </div>
              </section>
            ))}

            {exportError && (
              <p role="alert" className="text-sm text-red-600 dark:text-red-400 mb-4">{exportError}</p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={exporting || !sdkReady}
                className="inline-flex items-center gap-2 bg-blue-600 text-white px-5 py-2.5 rounded-md text-sm font-medium hover:bg-blue-700 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
              >
                {exporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                {exporting ? 'Se generează...' : 'Descarcă PDF completat'}
              </button>
              <button
                type="button"
                disabled={downloadingOriginal}
                onClick={downloadOriginal}
                className="inline-flex items-center gap-2 border border-red-300 dark:border-red-800 text-red-600 dark:text-red-400 px-5 py-2.5 rounded-md text-sm font-medium hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
              >
                {downloadingOriginal ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                {downloadingOriginal ? 'Se descarcă...' : 'Descarcă PDF original'}
              </button>
            </div>
          </form>
        </div>

        <div className={`mt-10 lg:mt-0 ${pdfOnly ? '' : 'lg:sticky lg:top-20'}`}>
          <div className="flex items-center justify-between gap-2 mb-2">
            <p className="text-sm text-gray-500 dark:text-gray-400 truncate">
              Completare direct în PDF sau din formular — câmpurile se sincronizează
            </p>
            <button
              type="button"
              onClick={() => setPdfOnly((v) => !v)}
              aria-pressed={pdfOnly}
              className="hidden lg:inline-flex items-center gap-1.5 px-2 py-1 text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 rounded transition-colors shrink-0"
            >
              {pdfOnly ? <PanelLeftOpen className="w-4 h-4" aria-hidden="true" /> : <PanelLeftClose className="w-4 h-4" aria-hidden="true" />}
              {pdfOnly ? 'Afișează formularul' : 'Doar PDF'}
            </button>
          </div>
          {LICENSE_KEY ? (
            <IsolatedRoot className="h-[calc(100vh-10rem)] min-h-[600px] border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden bg-white dark:bg-gray-900">
              <SdkWorkspace
                licenseKey={LICENSE_KEY}
                template={template}
                pdfBytes={pdfBytes}
                values={values}
                onFieldChange={onFieldChange}
                registerSaver={registerSaver}
                focusedField={focusedField}
              />
            </IsolatedRoot>
          ) : (
            <div role="alert" className="p-6 border border-amber-200 dark:border-amber-900/60 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-sm text-amber-900 dark:text-amber-200">
              Editorul PDF SDK nu este configurat: lipsește <code className="font-mono">VITE_PDFSDK_LICENSE_KEY</code>.
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
