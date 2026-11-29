import { createArrivals } from "./arrivals.ts"
import { createCanvas, createCanvasWindow } from "./canvas.ts"
import { defaultSettings } from "./defaults.ts"
import { SnowFlake } from "./snow-flake.ts"

if (Symbol.dispose === undefined || Symbol.dispose === null) {
  Reflect.set(Symbol, "dispose", Symbol("Symbol.dispose"))
}

/** How empty space gets filled. */
export type FillMode = "instant" | "none"

/** Mutable settings for a snow animation. */
export interface SnowSettings {
  /**
   * Freeze flake motion. Resuming ignores the time spent paused. On tall containers, scrolling
   * preserves flakes within the drawing buffer and applies `fillMode` to newly drawn areas.
   */
  paused: boolean
  /** Average flake diameter in CSS pixels. */
  flakeSize: number
  /** Standard deviation of flake diameters in CSS pixels. */
  flakeSizeDeviation: number
  /** Flake color as a CSS color string. */
  flakeColor: string
  /** Mean of the visible speed distribution in CSS pixels per second. */
  flakeSpeed: number
  /** Standard deviation of speeds in CSS pixels per second. */
  flakeSpeedDeviation: number
  /** Average number of snowflakes per 1,000 by 1,000 CSS-pixel area. */
  density: number
  /**
   * How to fill empty space at startup and in newly rendered areas.
   * "instant" fills it at once; "none" lets flakes drift in from the edges.
   */
  fillMode: FillMode
  /**
   * Average direction in degrees from vertically downward.
   * 90 is left, 180 is up, and -90 is right.
   */
  flakeDirection: number
  /** Standard deviation of directions in degrees. */
  flakeDirectionDeviation: number
  /** Show the frame rate. */
  showFps: boolean
}

/** A running snow animation: its settings, plus teardown. */
export interface SnowAnimation extends SnowSettings {
  /**
   * Stop the animation for good: cancel the scheduled frame, disconnect observation, and remove
   * the elements owned by Snow. Container styles are left unchanged.
   * Later calls and `paused` changes do nothing.
   */
  dispose: () => void
  /** Same as `dispose()`, so `using animation = snow(container)` disposes at the end of the scope. */
  [Symbol.dispose]: () => void
}

/** Canvas dimensions in CSS pixels. */
export interface CanvasSize {
  width: number
  height: number
}

/** Resized canvas and the region shared with its previous size. */
interface ExposedArea extends CanvasSize {
  top: number
  overlapTop: number
  overlapWidth: number
  overlapHeight: number
}

const numericSettingKeys = [
  "flakeSize",
  "flakeSizeDeviation",
  "flakeSpeed",
  "flakeSpeedDeviation",
  "flakeDirection",
  "flakeDirectionDeviation",
] as const

/**
 * Animate snow at a target visible density, with geometry measured in CSS pixels.
 *
 * @remarks
 * The `"instant"` fill mode seeds newly rendered areas. Later flakes enter through the edges.
 * Existing flakes keep their settings, so changes take effect as new flakes arrive.
 * Size and position the container with CSS, for example `position: relative`. Snow fills its padding box.
 * Snow owns and removes its drawing canvas and measuring element.
 */
export function snow(host: HTMLElement, options?: Partial<SnowSettings>): SnowAnimation {
  const surface = createCanvas(host)
  const { canvas } = surface
  const context = canvas.getContext("2d")

  if (context === null) {
    throw new Error(`Could not fetch canvas' context.`)
  }

  const snowFlakes: SnowFlake[] = []
  let animationFrameId: number | null = null
  let lastFrameTime = performance.now()
  let width = 0
  let height = 0
  let top = 0
  let surfaceSize: CanvasSize = { width: 0, height: 0 }
  let observedMeasurement: HTMLElement | undefined
  let canvasWindow: ReturnType<typeof createCanvasWindow> | undefined
  const arrivals = createArrivals()

  const frameDurations: number[] = []
  const maxFrameDurations = 50
  let nextFrameDurationIndex = 0

  /** Advance and render one animation frame. */
  const loop = (now: DOMHighResTimeStamp): void => {
    animationFrameId = null

    validateSettings()
    const layoutChanged = canvasWindow !== undefined && host.isConnected && updateViewport()

    if (isPaused) {
      if (layoutChanged) {
        render()
      }

      return
    }

    // The frame timestamp can precede the resume time; also avoid large jumps after a delayed frame.
    const deltaTime = Math.min(Math.max(0, (now - lastFrameTime) / 1000), 0.1)

    advanceFlakes(deltaTime)

    lastFrameTime = now

    frameDurations[nextFrameDurationIndex] = deltaTime
    nextFrameDurationIndex = (nextFrameDurationIndex + 1) % maxFrameDurations

    render()
    animationFrameId = requestAnimationFrame(loop)
  }

  /** Move flakes, remove departures, and admit arrivals. */
  const advanceFlakes = (deltaTime: number): void => {
    // Compact in place to preserve drawing order without allocating another array.
    let survivingCount = 0

    for (const snowFlake of snowFlakes) {
      snowFlake.tick(deltaTime)

      if (snowFlake.isInRectangle(width, height, top)) {
        snowFlakes[survivingCount] = snowFlake
        survivingCount += 1
      }
    }

    snowFlakes.length = survivingCount
    arrivals.advance({
      deltaTime,
      settings: animation,
      bounds: { width, height },
      onArrival: ({ flake, age }) => {
        flake.y += top
        flake.tick(age)

        if (flake.isInRectangle(width, height, top)) {
          snowFlakes.push(flake)
        }
      },
    })
  }

  /** Populate newly exposed space with uniformly positioned flakes. */
  const fillExposedArea = (
    count: number,
    {
      width: nextWidth,
      height: nextHeight,
      top: nextTop,
      overlapTop,
      overlapWidth,
      overlapHeight,
    }: ExposedArea,
  ): void => {
    for (let i = 0; i < count; i += 1) {
      const snowFlake = new SnowFlake(animation)
      const radius = snowFlake.size / 2

      // Include partly visible circles to match the coverage of incoming flakes.
      if (overlapWidth === 0 || overlapHeight === 0) {
        snowFlake.x = Math.random() * (nextWidth + snowFlake.size) - radius
        snowFlake.y = nextTop + Math.random() * (nextHeight + snowFlake.size) - radius
      } else {
        // The right strip spans the new region; the top and bottom strips use the shared width.
        const rightArea = (nextWidth - overlapWidth) * (nextHeight + snowFlake.size)
        const verticalArea = (overlapWidth + snowFlake.size) * (nextHeight - overlapHeight)

        if (Math.random() * (rightArea + verticalArea) < rightArea) {
          snowFlake.x = overlapWidth + radius + Math.random() * (nextWidth - overlapWidth)
          snowFlake.y = nextTop + Math.random() * (nextHeight + snowFlake.size) - radius
        } else {
          snowFlake.x = Math.random() * (overlapWidth + snowFlake.size) - radius
          const offset = Math.random() * (nextHeight - overlapHeight)
          snowFlake.y =
            nextTop + offset + (offset < overlapTop - nextTop ? -radius : overlapHeight + radius)
        }
      }

      snowFlakes.push(snowFlake)
    }
  }

  const validateSettings = (): void => {
    if (!Number.isFinite(animation.density) || animation.density < 0) {
      throw new RangeError("density must be a finite, nonnegative number")
    }

    for (const key of numericSettingKeys) {
      if (!Number.isFinite(animation[key])) {
        throw new RangeError(`${key} must be a finite number`)
      }
    }
  }

  /** Keep flakes in the area shared with the previous size, and fill the rest if requested. */
  const applyLayout = (nextWidth: number, nextHeight: number, nextTop: number): boolean => {
    const overlapTop = Math.max(top, nextTop)
    const overlapWidth = Math.min(width, nextWidth)
    const overlapHeight = Math.max(0, Math.min(top + height, nextTop + nextHeight) - overlapTop)
    const count = Math.round((animation.density * nextWidth * nextHeight) / 1_000_000)

    if (!Number.isSafeInteger(count)) {
      throw new RangeError("density produces too many snowflakes")
    }

    if (nextWidth === width && nextHeight === height && nextTop === top) {
      return false
    }

    const overlapCount = Math.round((animation.density * overlapWidth * overlapHeight) / 1_000_000)

    // Preserve the shared region; only newly exposed space needs immediate filling.
    const exposedCount = animation.fillMode === "instant" ? count - overlapCount : 0
    let survivingCount = 0

    for (const snowFlake of snowFlakes) {
      if (
        overlapWidth > 0 &&
        overlapHeight > 0 &&
        snowFlake.isInRectangle(overlapWidth, overlapHeight, overlapTop)
      ) {
        snowFlakes[survivingCount] = snowFlake
        survivingCount += 1
      }
    }

    snowFlakes.length = survivingCount

    fillExposedArea(exposedCount, {
      width: nextWidth,
      height: nextHeight,
      top: nextTop,
      overlapTop,
      overlapWidth,
      overlapHeight,
    })

    width = nextWidth
    height = nextHeight
    top = nextTop

    return true
  }

  const updateViewport = (resized = false): boolean => {
    const { width: cssWidth, height: cssHeight } = surfaceSize

    if (canvasWindow === undefined) {
      return applyLayout(cssWidth, cssHeight, 0)
    }

    const area = canvasWindow.area(cssHeight)

    if (!resized && cssWidth === width && area.height === height && area.top === top) {
      return false
    }

    const changed = applyLayout(cssWidth, area.height, area.top)

    if (changed || resized) {
      canvasWindow.update(cssWidth, area.height, area.top)
    }

    return changed
  }

  const onViewportChange = (): void => {
    if (
      isPaused &&
      !isDisposed &&
      canvasWindow !== undefined &&
      host.isConnected &&
      animationFrameId === null
    ) {
      animationFrameId = requestAnimationFrame(loop)
    }
  }

  /**
   * Match the canvas resolution to its displayed size, then redraw without advancing time.
   * Setting the resolution erases the bitmap, so the redraw is required.
   */
  const resize = (box?: Pick<DOMRectReadOnly, "width" | "height">): void => {
    validateSettings()
    const { width: cssWidth, height: cssHeight, windowed } = surface.resize(box)
    surfaceSize = { width: cssWidth, height: windowed && !host.isConnected ? 0 : cssHeight }

    if (windowed && host.isConnected) {
      canvasWindow ??= createCanvasWindow(host, surface.measurement, canvas, onViewportChange)
    } else {
      canvasWindow?.remove()
      canvasWindow = undefined
    }

    updateViewport(true)
    render()

    if (observedMeasurement !== surface.measurement) {
      if (observedMeasurement !== undefined) {
        resizeObserver.unobserve(observedMeasurement)
      }

      observedMeasurement = surface.measurement
      resizeObserver.observe(observedMeasurement)
    }
  }

  /** Draw the current scene without advancing time. */
  const render = (): void => {
    context.save()
    // Keep positions and density in CSS pixels even when the canvas bitmap has more pixels.
    context.setTransform(
      width > 0 ? canvas.width / width : 1,
      0,
      0,
      height > 0 ? canvas.height / height : 1,
      0,
      0,
    )

    context.clearRect(0, 0, width, height)

    let currentColor: string | undefined

    for (const snowFlake of snowFlakes) {
      if (snowFlake.size <= 0) {
        continue
      }

      if (currentColor !== snowFlake.color) {
        context.fillStyle = snowFlake.color
        currentColor = snowFlake.color
      }

      // Separate fills preserve overlap opacity and drawing order, including mixed colors.
      context.beginPath()
      context.arc(snowFlake.x, snowFlake.y - top, snowFlake.size / 2, 0, 2 * Math.PI)
      context.fill()
    }

    if (animation.showFps) {
      const averageFrameDuration =
        frameDurations.length > 0
          ? frameDurations.reduce((a, b) => a + b, 0) / frameDurations.length
          : 0

      context.font = "20px sans-serif"
      context.fillStyle = "red"
      const fps = averageFrameDuration > 0 ? Math.round(1 / averageFrameDuration) : 0
      context.fillText(`${fps} FPS`, 10, 30 - top)
    }

    context.restore()
  }

  let isPaused = options?.paused ?? false
  let isDisposed = false

  const startFrames = (): void => {
    lastFrameTime = performance.now()
    animationFrameId ??= requestAnimationFrame(loop)
  }

  const stopFrames = (): void => {
    if (animationFrameId !== null) {
      cancelAnimationFrame(animationFrameId)
      animationFrameId = null
    }
  }

  let pixelRatioQuery: MediaQueryList | undefined

  const watchPixelRatio = (): void => {
    pixelRatioQuery?.removeEventListener("change", onPixelRatioChange)
    pixelRatioQuery = matchMedia(`(resolution: ${devicePixelRatio}dppx)`)
    pixelRatioQuery.addEventListener("change", onPixelRatioChange)
  }

  const onPixelRatioChange = (): void => {
    if (isDisposed) {
      return
    }

    watchPixelRatio()

    if (host.isConnected) {
      resize()
    }
  }

  const resizeObserver = new ResizeObserver((entries) => {
    // A container off the page reports an empty size, which would drop every flake.
    if (isDisposed) {
      return
    }

    if (!host.isConnected) {
      canvasWindow?.remove()
      canvasWindow = undefined

      return
    }

    for (const { contentRect, target } of entries) {
      if (target === surface.measurement) {
        resize(contentRect)
      }
    }
  })

  const dispose = (): void => {
    if (isDisposed) {
      return
    }

    isDisposed = true
    resizeObserver.disconnect()
    pixelRatioQuery?.removeEventListener("change", onPixelRatioChange)
    stopFrames()

    context.clearRect(0, 0, canvas.width, canvas.height)
    canvasWindow?.remove()
    surface.remove()
  }

  const animation: SnowAnimation = {
    ...defaultSettings,
    ...options,
    get paused() {
      return isPaused
    },
    set paused(value) {
      if (isDisposed || value === isPaused) {
        return
      }

      isPaused = value

      if (value) {
        stopFrames()
        onViewportChange()
      } else {
        startFrames()
      }
    },
    dispose,
    [Symbol.dispose]: dispose,
  }

  validateSettings()

  try {
    host.append(canvas)
    resize()
    watchPixelRatio()

    if (!isPaused) {
      startFrames()
    }
  } catch (error) {
    dispose()
    throw error
  }

  return animation
}
