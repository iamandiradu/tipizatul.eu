import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// Renders `children` into a separate React root, outside the app's
// <StrictMode>. The PDF SDK (@sdk-pdf/react) requires Strict Mode to be off:
// its double-invoked effects leave text styling and form widgets
// unresponsive. Turning Strict Mode off app-wide would change the rest of the
// platform, so only this subtree escapes it.
//
// The outer tree still runs in Strict Mode, so in dev this component mounts,
// unmounts and mounts again. Each mount gets its own fresh container element,
// which keeps React from warning about a container reused by two roots.
export default function IsolatedRoot({ children, className }: { children: ReactNode; className?: string }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<Root | null>(null)

  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const el = document.createElement('div')
    el.style.height = '100%'
    host.appendChild(el)
    const root = createRoot(el)
    rootRef.current = root
    return () => {
      rootRef.current = null
      // Unmounting a root synchronously during another root's commit warns;
      // defer it to the next task.
      setTimeout(() => {
        root.unmount()
        el.remove()
      }, 0)
    }
  }, [])

  // Re-render the inner root on every outer render, so props flow in.
  useLayoutEffect(() => {
    rootRef.current?.render(children)
  })

  return <div ref={hostRef} className={className} />
}
