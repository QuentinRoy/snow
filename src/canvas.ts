/** Computed lengths are pixels, but some other values may be returned when the element is not rendered. */
function pixels(value: string): number {
  const match = /^(?<number>\d+(?:\.\d+)?(?:e[+-]?\d+)?)px$/iu.exec(value)

  return Number(match?.groups?.number) || 0
}

const maxBitmapHeight = 4096
const maxFullHeight = 2048
const scrollBuffer = 512

function isShadowRoot(node: Node): node is ShadowRoot {
  return node.nodeType === Node.DOCUMENT_FRAGMENT_NODE && "host" in node
}

function styleSurface(element: HTMLElement): void {
  element.setAttribute("aria-hidden", "true")
  Object.assign(element.style, {
    all: "unset",
    display: "block",
    pointerEvents: "none",
    position: "absolute",
    left: 0,
    top: 0,
    width: "100%",
    height: "100%",
    overflow: "clip",
    overflowAnchor: "none",
  })
}

/** Own a responsive canvas without stretching its previous bitmap during resize. */
export function createCanvas(host: HTMLElement) {
  const canvas = host.ownerDocument.createElement("canvas")
  styleSurface(canvas)
  Object.assign(canvas.style, { objectFit: "none", objectPosition: "0 0", transformOrigin: "0 0" })

  let measure: HTMLDivElement | undefined
  let layoutScale = 1
  let positionChecked = false

  return {
    canvas,
    get measurement() {
      return measure ?? canvas
    },
    resize(box?: Pick<DOMRectReadOnly, "width" | "height">) {
      if (!positionChecked && host.isConnected) {
        if (getComputedStyle(host).position === "static") {
          console.warn(
            "snow() requires a positioned container, for example position: relative.",
            host,
          )
        }

        positionChecked = true
      }

      let width: number
      let height: number
      const scale = measure === undefined ? layoutScale : 1

      if (box === undefined) {
        const style = getComputedStyle(measure ?? canvas)
        width = pixels(style.width) / scale
        height = pixels(style.height) / scale
      } else {
        width = box.width / scale
        height = box.height / scale
      }

      const pixelRatio = devicePixelRatio
      const windowed = height > maxFullHeight || Math.round(height * pixelRatio) > maxBitmapHeight

      if (windowed) {
        if (measure === undefined) {
          measure = host.ownerDocument.createElement("div")
          styleSurface(measure)
          measure.style.visibility = "hidden"
          canvas.before(measure)
        }

        return { width, height, windowed }
      }

      if (measure !== undefined || pixelRatio !== layoutScale) {
        // The full bitmap uses a scaled CSS box so object-fit:none keeps older pixels unscaled.
        measure?.remove()
        measure = undefined
        layoutScale = pixelRatio
        Object.assign(canvas.style, {
          top: "0px",
          width: `${100 * layoutScale}%`,
          height: `${100 * layoutScale}%`,
          transform: `scale(${1 / layoutScale})`,
          objectFit: "none",
        })
      }

      canvas.width = Math.round(width * pixelRatio)
      canvas.height = Math.round(height * pixelRatio)

      return { width, height, windowed }
    },
    remove() {
      measure?.remove()
      canvas.remove()
    },
  }
}

/**
 * Draw into a small bitmap that scrolls with the page. Move it in steps so it can
 * cover the viewport through short scrolls without shifting the drawing origin.
 */
export function createCanvasWindow(
  host: HTMLElement,
  measure: HTMLElement,
  canvas: HTMLCanvasElement,
  onViewportChange: () => void,
) {
  canvas.style.objectFit = "fill"
  canvas.style.transform = "none"

  const view = host.ownerDocument.defaultView
  const listeners = new AbortController()
  const options = { capture: true, passive: true, signal: listeners.signal }
  view?.addEventListener("scroll", onViewportChange, options)
  view?.addEventListener("resize", onViewportChange, options)

  // Scroll events stay inside their shadow tree, including scrollers around slots.
  let element: Element | null = host

  while (element !== null) {
    const parent: Element | null = element.assignedSlot ?? element.parentElement

    if (parent !== null) {
      element = parent
      continue
    }

    const root = element.getRootNode()

    if (!isShadowRoot(root)) {
      break
    }

    root.addEventListener("scroll", onViewportChange, options)
    element = root.host
  }

  // While paused, visibility changes can wake the renderer without a continuous frame loop.
  const visibility = new IntersectionObserver(onViewportChange)
  visibility.observe(measure)
  visibility.observe(canvas)

  return {
    area(height: number) {
      const bounds = measure.getBoundingClientRect()
      const scale = bounds.height / height
      const viewportHeight = view?.innerHeight ?? 0

      if (scale === 0 || viewportHeight === 0) {
        return { top: 0, height: 0 }
      }

      const visibleTop = -bounds.top / scale
      const visibleHeight = viewportHeight / scale

      if (visibleTop + visibleHeight <= -scrollBuffer || visibleTop >= height + scrollBuffer) {
        return { top: 0, height: 0 }
      }

      const bufferedHeight = Math.min(
        height,
        (Math.ceil(visibleHeight / scrollBuffer) + 3) * scrollBuffer,
      )

      const bufferedTop = (Math.floor(visibleTop / scrollBuffer) - 1) * scrollBuffer

      return {
        top: Math.max(0, Math.min(height - bufferedHeight, bufferedTop)),
        height: bufferedHeight,
      }
    },
    update(width: number, height: number, top: number) {
      // Bound the backing resolution even when a large viewport uses a high pixel ratio.
      const pixelRatio = Math.min(
        devicePixelRatio,
        maxBitmapHeight / width,
        maxBitmapHeight / height,
      )

      const bitmapWidth = height > 0 ? Math.round(width * pixelRatio) : 0
      const bitmapHeight = width > 0 ? Math.round(height * pixelRatio) : 0

      if (canvas.width !== bitmapWidth) {
        canvas.width = bitmapWidth
      }

      if (canvas.height !== bitmapHeight) {
        canvas.height = bitmapHeight
      }

      Object.assign(canvas.style, {
        top: `${top}px`,
        width: `${width}px`,
        height: `${height}px`,
      })
    },
    remove() {
      listeners.abort()
      visibility.disconnect()
    },
  }
}
