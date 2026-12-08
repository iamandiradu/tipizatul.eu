import type { PdfPageInfo } from '@/components/PdfPreview'
import type { WidgetRect } from '@/lib/pdf-widget-rects'

// Space kept between the widget and the edge of the preview after scrolling,
// in CSS px, so the field isn't glued to the border.
const MARGIN = 48

// Scrolls the classic PdfPreview so the widget of `pdfFieldName` is visible,
// e.g. when the user focuses that field in the side form and it sits on
// another page. Only the preview's own scroll box moves, never the window.
// Does nothing when the widget is already fully in view, when the field has
// no widget, or when the preview isn't shown (mobile, PDF-only iframe mode).
//
// Returns whether it scrolled, for tests.
export function scrollPreviewToField(
  pages: readonly PdfPageInfo[],
  widgetRects: readonly WidgetRect[],
  pdfFieldName: string,
  behavior: ScrollBehavior = 'smooth',
): boolean {
  const rect = widgetRects.find((r) => r.pdfFieldName === pdfFieldName)
  if (!rect) return false
  const page = pages.find((p) => p.pageIndex === rect.pageIndex)
  if (!page || !page.wrapper.isConnected) return false

  const container = findScrollParent(page.wrapper)
  if (!container || container.clientHeight === 0) return false

  // PDF user space has its origin at the bottom-left; CSS at the top-left.
  const widgetTop = (page.pdfHeight - (rect.y + rect.height)) * page.scale
  const widgetHeight = rect.height * page.scale

  const pageTopInContainer =
    page.wrapper.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
  const top = pageTopInContainer + widgetTop
  const bottom = top + widgetHeight

  const viewTop = container.scrollTop
  const viewBottom = viewTop + container.clientHeight
  if (top >= viewTop && bottom <= viewBottom) return false

  // Like scrollIntoView 'nearest': scrolling up puts the widget near the top,
  // scrolling down puts it near the bottom.
  const next = top < viewTop ? top - MARGIN : bottom - container.clientHeight + MARGIN
  container.scrollTo({ top: Math.max(0, next), behavior })
  return true
}

function findScrollParent(el: HTMLElement): HTMLElement | null {
  let node = el.parentElement
  while (node) {
    const { overflowY } = getComputedStyle(node)
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node
    node = node.parentElement
  }
  return null
}
