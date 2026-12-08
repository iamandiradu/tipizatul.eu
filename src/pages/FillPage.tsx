import { useEffect, useState } from 'react'
import { useParams, useSearchParams, useNavigate, Link } from 'react-router-dom'
import { useForm, type Resolver } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { ArrowLeftRight, ChevronRight, Code2, Download, Loader2, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { fetchTemplate } from '@/lib/firestore'
import { fetchPdfFromDrive } from '@/lib/drive'
import { fillAndDownload, fillPdf, triggerPdfDownload } from '@/lib/pdf-fill'
import { buildZodSchema } from '@/lib/schema-builder'
import { useDocumentMeta } from '@/lib/useDocumentMeta'
import { useDevMode } from '@/lib/useDevMode'
import { NO_ORG, templateCounty } from '@/lib/template-grouping'
import { useSessionStore } from '@/stores/sessionStore'
import PdfPreview, { type PdfPageInfo } from '@/components/PdfPreview'
import SignatureOverlay from '@/components/SignatureOverlay'
import { harvestWidgetRects, type WidgetRect } from '@/lib/pdf-widget-rects'
import { scrollPreviewToField } from '@/lib/scroll-to-widget'
import FormField from '@/components/FormField'
import VoteWidget from '@/components/VoteWidget'
import AccuracyBadge from '@/components/AccuracyBadge'
import type { Template, FormValues } from '@/types/template'

export default function FillPage() {
  const { id } = useParams<{ id: string }>()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const [template, setTemplate] = useState<Template | null>(null)
  const [pdfBytes, setPdfBytes] = useState<ArrayBuffer | null>(null)
  const [notFound, setNotFound] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [downloadingOriginal, setDownloadingOriginal] = useState(false)
  const [previewBytes, setPreviewBytes] = useState<Uint8Array | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [pdfOnly, setPdfOnly] = useState(false)
  const [pdfPages, setPdfPages] = useState<PdfPageInfo[]>([])
  const [widgetRects, setWidgetRects] = useState<WidgetRect[]>([])
  const [iframeUrl, setIframeUrl] = useState<string | null>(null)

  const { formDraft, setFormDraft } = useSessionStore()
  const { dev } = useDevMode()

  // Restore saved defaults from session if user navigated back to this template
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
          const bytes = await fetchPdfFromDrive(tmpl.driveFileId)
          setPdfBytes(bytes)
        } catch (err) {
          setLoadError(err instanceof Error ? err.message : 'Nu s-a putut încărca PDF-ul.')
        }
      })
      .catch(() => setNotFound(true))
  }, [id])

  // SEO metadata for this form. Falls back to a generic title while loading
  // so search engines that respect <title> changes still index something.
  const seoTitle = template
    ? `${template.name}${template.organization ? ' — ' + template.organization : ''}`
    : 'Formular tipizat'
  const seoDescription = template
    ? `Completați online formularul „${template.name}"${template.organization ? ` emis de ${template.organization}` : ''}${template.county ? ` (${template.county})` : ''}. Descărcați PDF-ul gata de imprimat sau de transmis prin canalele oficiale.`
    : 'Completați online un formular tipizat emis de o instituție publică din România.'
  useDocumentMeta({
    title: seoTitle,
    description: seoDescription,
    canonical: id ? `https://tipizatul.eu/fill/${id}` : undefined,
    noindex: notFound || !template,
  })

  // JSON-LD structured data so search engines treat each form as a real
  // government document, not a generic SPA URL. The Vercel function for
  // /fill/:id already injects this server-side (marked data-ssr); skip when
  // present so we don't ship two copies on first paint.
  useEffect(() => {
    if (!template) return
    if (document.head.querySelector('script[type="application/ld+json"][data-ssr]')) return
    const ld: Record<string, unknown> = {
      '@context': 'https://schema.org',
      '@type': 'DigitalDocument',
      name: template.name,
      description: seoDescription,
      inLanguage: 'ro',
      isAccessibleForFree: true,
      fileFormat: 'application/pdf',
      url: `https://tipizatul.eu/fill/${template.id}`,
    }
    if (template.organization) {
      ld.publisher = { '@type': 'GovernmentOrganization', name: template.organization }
    }
    if (template.county) {
      ld.spatialCoverage = { '@type': 'AdministrativeArea', name: template.county }
    }
    const script = document.createElement('script')
    script.type = 'application/ld+json'
    script.text = JSON.stringify(ld)
    document.head.appendChild(script)
    return () => { script.remove() }
  }, [template, seoDescription])

  const zodSchema = template ? buildZodSchema(template) : null

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    getValues,
    formState: { errors },
  } = useForm<FormValues>({
    resolver: zodSchema ? (zodResolver(zodSchema) as Resolver<FormValues>) : undefined,
    defaultValues: savedValues as FormValues | undefined,
    mode: 'onBlur',
  })

  // Deep-link prefill for shared templates: /fill/:id?institution=X fills the
  // addressee slot (canonical field name `institutie`) so one generic template
  // serves every institution with a pre-addressed link. A saved draft wins —
  // never overwrite what the user already typed.
  useEffect(() => {
    if (!template) return
    const institution = searchParams.get('institution')
    if (!institution) return
    if (!template.fields.some((f) => f.pdfFieldName === 'institutie')) return
    if (savedValues && (savedValues as FormValues)['institutie']) return
    setValue('institutie', institution, { shouldDirty: true, shouldValidate: false })
  }, [template, searchParams, savedValues, setValue])

  // Persist form values to session store as the user types
  useEffect(() => {
    if (!id || !template) return
    const subscription = watch((values) => {
      setFormDraft({ templateId: id, values: values as FormValues })
    })
    return () => subscription.unsubscribe()
  }, [id, template, watch, setFormDraft])

  // Live PDF preview — debounce form changes by 1s, then re-fill the PDF and
  // swap the bytes shown in the iframe. Runs only on md+ where the iframe is
  // actually visible (mobile shows an "open in OS viewer" link instead).
  // Harvest signature widget rects from the ORIGINAL pdfBytes once. fillPdf
  // calls flatten() on every preview, which strips the form annotations
  // out of the live preview bytes — without this, the overlay loses its
  // anchor after the first re-render.
  useEffect(() => {
    if (!pdfBytes) return
    let cancelled = false
    harvestWidgetRects(pdfBytes)
      .then((rects) => { if (!cancelled) setWidgetRects(rects) })
      .catch((err) => {
        if (cancelled) return
        console.warn('[fill] harvestWidgetRects failed', err)
        setWidgetRects([])
      })
    return () => { cancelled = true }
  }, [pdfBytes])

  useEffect(() => {
    if (!template || !pdfBytes) return
    if (typeof window === 'undefined' || !window.matchMedia('(min-width: 768px)').matches) return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let inFlight = false
    let pending = false

    const regenerate = async () => {
      if (inFlight) {
        pending = true
        return
      }
      inFlight = true
      setPreviewing(true)
      try {
        do {
          pending = false
          // Signatures are rendered by the overlay component, not baked
          // into the preview bytes — otherwise the user would see two
          // copies during drag (the baked one + the overlay).
          const bytes = await fillPdf(template, pdfBytes, getValues(), { skipSignatures: true })
          if (cancelled) return
          setPreviewBytes(bytes)
        } while (pending && !cancelled)
      } catch (err) {
        console.warn('[fill preview]', err)
      } finally {
        inFlight = false
        if (!cancelled) setPreviewing(false)
      }
    }

    const subscription = watch(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(regenerate, 500)
    })

    // If the user returned with saved values, render those immediately.
    const initial = getValues()
    if (Object.values(initial).some((v) => v !== undefined && v !== '' && v !== false)) {
      regenerate()
    }

    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      subscription.unsubscribe()
    }
  }, [template, pdfBytes, watch, getValues])

  // PDF-only mode renders the document in an <iframe> so browser-native
  // AcroForm interaction kicks in (clickable fields, on-page typing). Build
  // a blob URL only while that mode is active, and only on screens where the
  // form/PDF split exists in the first place.
  useEffect(() => {
    if (!pdfOnly || !pdfBytes) return
    const bytes = previewBytes ?? pdfBytes
    const blob = new Blob([bytes], { type: 'application/pdf' })
    const url = URL.createObjectURL(blob)
    setIframeUrl(url)
    return () => {
      URL.revokeObjectURL(url)
      setIframeUrl(null)
    }
  }, [pdfOnly, pdfBytes, previewBytes])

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
      <div className="animate-pulse">
        <div className="flex items-center gap-2 mb-6">
          <div className="w-9 h-9 rounded-md bg-gray-200 dark:bg-gray-800" />
          <div className="h-6 bg-gray-200 dark:bg-gray-800 rounded w-2/3" />
        </div>
        <div className="space-y-4">
          {[...Array(5)].map((_, i) => (
            <div key={i}>
              <div className="h-3 bg-gray-200 dark:bg-gray-800 rounded w-1/4 mb-2" />
              <div className="h-10 bg-gray-200 dark:bg-gray-800 rounded" />
            </div>
          ))}
        </div>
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

  async function onSubmit(values: FormValues) {
    if (!template || !pdfBytes) return
    setExporting(true)
    setExportError(null)
    try {
      await fillAndDownload(template, pdfBytes, values)
      // Clear draft after a successful download
      setFormDraft(null)
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Eroare la generarea PDF-ului.')
    } finally {
      setExporting(false)
    }
  }

  const breadcrumbCounty = templateCounty(template)
  const breadcrumbOrg = template.organization || NO_ORG

  const fieldsByType = template.fields.reduce<Record<string, number>>((acc, f) => {
    acc[f.type] = (acc[f.type] ?? 0) + 1
    return acc
  }, {})
  const hiddenFieldCount = template.fields.filter((f) => f.hidden).length

  return (
    <div>
      <nav aria-label="Breadcrumb" className="mb-3">
        <ol className="flex flex-wrap items-center gap-y-1 text-sm">
          <li>
            <Link
              to={template.procedureId ? `/procedura/${template.procedureId}` : '/proceduri'}
              className="inline-flex items-center px-1.5 py-0.5 -ml-1.5 rounded text-gray-500 dark:text-gray-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-gray-100 dark:hover:bg-gray-800/60 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            >
              {template.procedureId ? 'Procedură' : 'Proceduri'}
            </Link>
          </li>
          <li aria-hidden="true" className="text-gray-300 dark:text-gray-700 flex items-center">
            <ChevronRight className="w-4 h-4 mx-0.5" />
          </li>
          <li className="px-1.5 py-0.5 text-gray-500 dark:text-gray-400 break-words">{breadcrumbCounty}</li>
          <li aria-hidden="true" className="text-gray-300 dark:text-gray-700 flex items-center">
            <ChevronRight className="w-4 h-4 mx-0.5" />
          </li>
          <li className="px-1.5 py-0.5 text-gray-800 dark:text-gray-200 font-medium break-words">{breadcrumbOrg}</li>
        </ol>
      </nav>
      {dev && (
        <div className="mb-4 px-3 py-2 rounded-md bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/60 text-xs font-mono text-amber-900 dark:text-amber-200 space-y-1">
          <div className="flex items-center gap-2 uppercase tracking-wide font-sans font-semibold text-[10px] opacity-80">
            <Code2 className="w-3.5 h-3.5" />
            Dev
          </div>
          <div>
            <span className="opacity-70">id:</span> {template.id}
            {' · '}
            <span className="opacity-70">version:</span> {template.version}
            {' · '}
            <span className="opacity-70">createdAt:</span> {template.createdAt}
            {template.archived && (
              <>
                {' · '}
                <span className="text-red-600 dark:text-red-400">archived</span>
              </>
            )}
          </div>
          <div className="break-all">
            <span className="opacity-70">driveFileId:</span> {template.driveFileId}
          </div>
          {template.originalDriveFileId && (
            <div className="break-all">
              <span className="opacity-70">originalDriveFileId:</span> {template.originalDriveFileId}
            </div>
          )}
          <div>
            <span className="opacity-70">fields:</span> {template.fields.length} total
            {' · '}
            {visibleFields.length} visible
            {hiddenFieldCount > 0 && <> · {hiddenFieldCount} hidden</>}
            {' · '}
            {Object.entries(fieldsByType)
              .map(([t, n]) => `${t}:${n}`)
              .join(' ')}
          </div>
          {template.voteCount && (
            <div>
              <span className="opacity-70">votes:</span> ↑{template.voteCount.up} ↓{template.voteCount.down}
              {template.voteCount.lastVoteAt && (
                <> · <span className="opacity-70">last:</span> {template.voteCount.lastVoteAt}</>
              )}
            </div>
          )}
        </div>
      )}
      <div className="flex items-center flex-wrap gap-2 mb-3">
        <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{template.name}</h1>
        {template.category && (
          <span className="text-xs bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-400 px-2 py-0.5 rounded-full">
            {template.category}
          </span>
        )}
        {/* A button, not a link: the experimental editor's license covers a
            limited number of documents a month, and every visit opens one.
            Crawlers follow hrefs on every form page, so there is no href to
            follow (robots.txt also disallows /fill/*\/sdk). */}
        <button
          type="button"
          onClick={() => navigate(`/fill/${template.id}/sdk${searchParams.toString() ? `?${searchParams}` : ''}`)}
          title="Editor PDF experimental, cu un număr limitat de deschideri pe lună"
          className="ml-auto inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-md border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
        >
          <ArrowLeftRight className="w-3.5 h-3.5" aria-hidden="true" />
          Editor PDF experimental
        </button>
      </div>

      {/* Shown before the form, not after: the user is about to spend minutes
          typing, so how much to trust these fields is information they need
          up front — not a footnote next to the download button. */}
      <AccuracyBadge template={template} variant="full" className="mb-6" />

      <div className={pdfOnly ? '' : 'lg:grid lg:grid-cols-[minmax(360px,520px)_minmax(0,1fr)] lg:gap-8 lg:items-start'}>
        <div className={pdfOnly ? 'lg:hidden' : ''}>
          <form
            onSubmit={handleSubmit(onSubmit)}
            noValidate
            // Bring the focused field's widget into view in the preview, so
            // the value shows while typing even when it is on another page.
            // React's onFocus bubbles, so one handler covers every field; the
            // input's name is the PDF field name (react-hook-form register).
            onFocus={(e) => {
              const target = e.target as EventTarget
              if (
                target instanceof HTMLInputElement ||
                target instanceof HTMLTextAreaElement ||
                target instanceof HTMLSelectElement
              ) {
                if (target.name) scrollPreviewToField(pdfPages, widgetRects, target.name)
              }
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
                disabled={exporting}
                className="inline-flex items-center gap-2 bg-blue-600 text-white px-5 py-2.5 rounded-md text-sm font-medium hover:bg-blue-700 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
              >
                {exporting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
                {exporting ? 'Se generează...' : 'Descarcă PDF completat'}
              </button>
              <button
                type="button"
                disabled={downloadingOriginal}
                onClick={async () => {
                  if (!template) return
                  const fileName = `${template.name} (necompletat).pdf`
                  // Prefer the truly-untouched bundle PDF when its Drive id is set;
                  // fall back to the AcroForm-injected bytes already loaded so this
                  // works for templates not yet backfilled.
                  if (!template.originalDriveFileId) {
                    triggerPdfDownload(pdfBytes, fileName)
                    return
                  }
                  setDownloadingOriginal(true)
                  setExportError(null)
                  try {
                    const bytes = await fetchPdfFromDrive(template.originalDriveFileId)
                    triggerPdfDownload(bytes, fileName)
                  } catch (err) {
                    setExportError(err instanceof Error ? err.message : 'Nu s-a putut descărca PDF-ul original.')
                  } finally {
                    setDownloadingOriginal(false)
                  }
                }}
                className="inline-flex items-center gap-2 border border-red-300 dark:border-red-800 text-red-600 dark:text-red-400 px-5 py-2.5 rounded-md text-sm font-medium hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
              >
                {downloadingOriginal ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
                {downloadingOriginal ? 'Se descarcă...' : 'Descarcă PDF original'}
              </button>
            </div>
          </form>

          <div className="mt-6">
            <VoteWidget
              templateId={template.id}
              initialUp={template.voteCount?.up ?? 0}
              initialDown={template.voteCount?.down ?? 0}
            />
          </div>
        </div>

        <div className={`mt-10 lg:mt-0 ${pdfOnly ? '' : 'lg:sticky lg:top-20'}`}>
          <div className="flex items-center justify-between gap-2 mb-2">
            <div className="flex items-center gap-2 min-w-0">
              <p className="text-sm text-gray-500 dark:text-gray-400 truncate">
                {pdfOnly
                  ? 'Completare directă în PDF'
                  : previewBytes
                    ? 'Previzualizare formular completat'
                    : 'Formular original (necompletat)'}
              </p>
              {previewing && !pdfOnly && (
                <span className="inline-flex items-center gap-1.5 text-xs text-gray-400 dark:text-gray-500 shrink-0">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  Se actualizează...
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setPdfOnly((v) => !v)}
              aria-pressed={pdfOnly}
              className="hidden lg:inline-flex items-center gap-1.5 px-2 py-1 text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 rounded transition-colors shrink-0"
            >
              {pdfOnly ? (
                <PanelLeftOpen className="w-4 h-4" aria-hidden="true" />
              ) : (
                <PanelLeftClose className="w-4 h-4" aria-hidden="true" />
              )}
              {pdfOnly ? 'Afișează formularul' : 'Doar PDF'}
            </button>
          </div>
          {pdfOnly ? (
            <>
              {iframeUrl && (
                <iframe
                  src={iframeUrl}
                  className="hidden lg:block w-full h-[calc(100vh-10rem)] min-h-[600px] border border-gray-200 dark:border-gray-700 rounded-lg bg-white"
                  title="Formular interactiv"
                />
              )}
              <div className="lg:hidden">
                <PdfPreview pdfBytes={previewBytes ?? pdfBytes} onPagesReady={setPdfPages} />
                <SignatureOverlay
                  pages={pdfPages}
                  widgetRects={widgetRects}
                  fields={template.fields}
                  values={watch() as Record<string, unknown>}
                  onPlacementChange={(name, next) =>
                    setValue(name, next, { shouldDirty: true, shouldValidate: false })
                  }
                />
              </div>
            </>
          ) : (
            <>
              <PdfPreview pdfBytes={previewBytes ?? pdfBytes} onPagesReady={setPdfPages} />
              <SignatureOverlay
                pages={pdfPages}
                widgetRects={widgetRects}
                fields={template.fields}
                values={watch() as Record<string, unknown>}
                onPlacementChange={(name, next) =>
                  setValue(name, next, { shouldDirty: true, shouldValidate: false })
                }
              />
            </>
          )}
        </div>
      </div>
    </div>
  )
}
