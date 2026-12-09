import type { ImageEditSelection, ImageInputRef } from './types'
import { decodeBase64Bytes, decodePng, detectImageMimeType, encodePngImageInput } from './png-codec'

export type ImageRegionErrorCode =
  | 'invalid-selection'
  | 'empty-selection'
  | 'selection-out-of-bounds'
  | 'selection-revision-mismatch'
  | 'source-decode-failed'
  | 'result-decode-failed'
  | 'unsupported-source'

export class ImageRegionError extends Error {
  constructor(
    readonly code: ImageRegionErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'ImageRegionError'
  }
}

export interface ImagePixelSize {
  width: number
  height: number
}

/** Canonical pixel selection or a compatible shorthand/corner selection. */
export type ImageEditSelectionInput = ImageEditSelection | (Partial<ImageEditSelection> & Record<string, unknown>)

export interface ResolvedImageRegion extends ImagePixelSize {
  x: number
  y: number
  /** The requested values before clipping to the decoded image. */
  requested: { x: number; y: number; width: number; height: number }
  /** True when the requested rectangle extended beyond the decoded image. */
  clipped: boolean
  /** True when only part of the requested rectangle overlapped the image. */
  partial: boolean
}

export interface ImageRegionCompositeOptions {
  /** Soft edge width in source pixels. 0 keeps hard pixel boundaries. */
  feather?: number
  /** Optional 0..255 coverage mask in patch pixel space. */
  mask?: Uint8Array | Uint8ClampedArray
  /** Mutate the source buffer in place, avoiding a second full-size allocation. */
  mutateSource?: boolean
}

export interface ImageRegionCompositeResult {
  data: Uint8ClampedArray
  width: number
  height: number
  region: ResolvedImageRegion
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function roundRect(
  value: number,
  rounding: 'nearest' | 'outward' | 'inward',
  mode: 'start' | 'end',
): number {
  if (rounding === 'nearest') return Math.round(value)
  if (rounding === 'outward') return mode === 'start' ? Math.floor(value) : Math.ceil(value)
  return mode === 'start' ? Math.ceil(value) : Math.floor(value)
}

export function normalizeImageEditSelection(selection: ImageEditSelectionInput): ImageEditSelection {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
    throw new ImageRegionError('invalid-selection', 'Selection must be an object')
  }
  const source = selection as ImageEditSelection & {
    left?: unknown
    top?: unknown
    right?: unknown
    bottom?: unknown
    unit?: unknown
    space?: unknown
    w?: unknown
    h?: unknown
    normalized?: unknown
    coordinates?: unknown
    revision?: unknown
    sourceRevision?: unknown
  }
  const aliases = [source.x, source.y, source.width ?? source.w, source.height ?? source.h]
  const cornerAliases = [source.left, source.top, source.right, source.bottom]
  if (aliases.some(value => value !== undefined) && !aliases.every(finiteNumber)) {
    throw new ImageRegionError('invalid-selection', 'Selection x/y/width/height must be finite numbers')
  }
  if (cornerAliases.some(value => value !== undefined) && !cornerAliases.every(finiteNumber)) {
    throw new ImageRegionError('invalid-selection', 'Selection left/top/right/bottom must be finite numbers')
  }
  if (aliases.every(value => value === undefined) && cornerAliases.every(value => value === undefined)) {
    throw new ImageRegionError('invalid-selection', 'Selection coordinates are missing')
  }
  const unit = source.unit ?? source.space ?? source.coordinates
  const normalizedFlag = source.normalized === true
  if (unit !== undefined && unit !== 'pixel' && unit !== 'normalized') {
    throw new ImageRegionError('invalid-selection', 'Selection unit must be pixel or normalized')
  }
  if (source.revision !== undefined && typeof source.revision !== 'string') {
    throw new ImageRegionError('invalid-selection', 'Selection revision must be a string')
  }

  let x: number
  let y: number
  let width: number
  let height: number
  if (cornerAliases.every(finiteNumber)) {
    const leftValue = Number(source.left)
    const topValue = Number(source.top)
    const rightValue = Number(source.right)
    const bottomValue = Number(source.bottom)
    const left = Math.min(leftValue, rightValue)
    const top = Math.min(topValue, bottomValue)
    x = left
    y = top
    width = Math.abs(rightValue - leftValue)
    height = Math.abs(bottomValue - topValue)
  } else {
    x = source.x!
    y = source.y!
    width = (source.width ?? source.w) as number
    height = (source.height ?? source.h) as number
  }
  if (width < 0) {
    x += width
    width = -width
  }
  if (height < 0) {
    y += height
    height = -height
  }
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new ImageRegionError('empty-selection', 'Selection width and height must be greater than zero')
  }
  if (typeof source.feather !== 'undefined' && (!finiteNumber(source.feather) || source.feather < 0)) {
    throw new ImageRegionError('invalid-selection', 'Selection feather must be a non-negative number')
  }
  return {
    ...selection,
    x,
    y,
    width,
    height,
    unit: unit ?? (normalizedFlag ? 'normalized' : 'pixel'),
  }
}

export function resolveImageEditRegion(
  selection: ImageEditSelectionInput,
  image: ImagePixelSize,
  options: { rounding?: 'nearest' | 'outward' | 'inward'; allowPartial?: boolean } = {},
): ResolvedImageRegion {
  if (!finiteNumber(image?.width) || !finiteNumber(image?.height) || image.width <= 0 || image.height <= 0) {
    throw new ImageRegionError('source-decode-failed', 'Decoded image dimensions are invalid')
  }
  const normalized = normalizeImageEditSelection(selection)
  const unit = normalized.unit ?? 'pixel'
  const rounding = options.rounding ?? 'outward'
  const pixelX = unit === 'normalized' ? normalized.x * image.width : normalized.x
  const pixelY = unit === 'normalized' ? normalized.y * image.height : normalized.y
  const pixelWidth = unit === 'normalized' ? normalized.width * image.width : normalized.width
  const pixelHeight = unit === 'normalized' ? normalized.height * image.height : normalized.height
  if (pixelWidth <= 0 || pixelHeight <= 0) {
    throw new ImageRegionError('empty-selection', 'Selection is empty after conversion to pixels')
  }
  let x0 = roundRect(pixelX, rounding, 'start')
  let y0 = roundRect(pixelY, rounding, 'start')
  let x1 = roundRect(pixelX + pixelWidth, rounding, 'end')
  let y1 = roundRect(pixelY + pixelHeight, rounding, 'end')
  if (x1 - x0 <= 0 || y1 - y0 <= 0) {
    throw new ImageRegionError('empty-selection', 'Selection is smaller than one pixel')
  }
  const intersects = x0 < image.width && y0 < image.height && x1 > 0 && y1 > 0
  if (!intersects) {
    throw new ImageRegionError(
      'selection-out-of-bounds',
      'Selection does not intersect the decoded image',
      { selection: normalized, imageWidth: image.width, imageHeight: image.height },
    )
  }
  const partial = x0 < 0 || y0 < 0 || x1 > image.width || y1 > image.height
  if (partial && options.allowPartial === false) {
    throw new ImageRegionError(
      'selection-out-of-bounds',
      'Selection extends beyond the decoded image',
      { selection: normalized, imageWidth: image.width, imageHeight: image.height },
    )
  }
  x0 = Math.max(0, x0)
  y0 = Math.max(0, y0)
  x1 = Math.min(image.width, x1)
  y1 = Math.min(image.height, y1)
  return {
    x: x0,
    y: y0,
    width: x1 - x0,
    height: y1 - y0,
    requested: { x: pixelX, y: pixelY, width: pixelWidth, height: pixelHeight },
    clipped: partial,
    partial,
  }
}

export function assertSelectionRevision(
  image: Pick<ImageInputRef, 'revision'>,
  selection: ImageEditSelectionInput,
): void {
  const selectionRevision = selection.revision ?? selection.sourceRevision
  if (typeof selectionRevision !== 'string' || !selectionRevision.trim()) return
  if (typeof image.revision !== 'string' || !image.revision.trim()) {
    throw new ImageRegionError(
      'selection-revision-mismatch',
      'Selection revision cannot be verified against the source image',
      { expectedRevision: selectionRevision },
    )
  }
  if (image.revision !== selectionRevision) {
    throw new ImageRegionError(
      'selection-revision-mismatch',
      'Selection was made on a different source image revision',
      { expectedRevision: selectionRevision, actualRevision: image.revision },
    )
  }
}

export function cropRgbaRegion(
  source: Uint8ClampedArray,
  image: ImagePixelSize,
  region: ResolvedImageRegion,
): Uint8ClampedArray {
  if (source.length !== image.width * image.height * 4) {
    throw new ImageRegionError('source-decode-failed', 'Source pixel buffer size does not match dimensions')
  }
  const output = new Uint8ClampedArray(region.width * region.height * 4)
  for (let y = 0; y < region.height; y += 1) {
    const sourceOffset = ((region.y + y) * image.width + region.x) * 4
    output.set(source.subarray(sourceOffset, sourceOffset + region.width * 4), y * region.width * 4)
  }
  return output
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  if (edge1 <= edge0) return value >= edge0 ? 1 : 0
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

function sampleBilinear(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const clampedX = Math.max(0, Math.min(width - 1, x))
  const clampedY = Math.max(0, Math.min(height - 1, y))
  const x0 = Math.floor(clampedX)
  const y0 = Math.floor(clampedY)
  const x1 = Math.min(width - 1, x0 + 1)
  const y1 = Math.min(height - 1, y0 + 1)
  const fx = clampedX - x0
  const fy = clampedY - y0
  const topLeft = (y0 * width + x0) * 4
  const topRight = (y0 * width + x1) * 4
  const bottomLeft = (y1 * width + x0) * 4
  const bottomRight = (y1 * width + x1) * 4
  const topAlpha = data[topLeft + 3] + (data[topRight + 3] - data[topLeft + 3]) * fx
  const bottomAlpha = data[bottomLeft + 3] + (data[bottomRight + 3] - data[bottomLeft + 3]) * fx
  const alpha = topAlpha + (bottomAlpha - topAlpha) * fy
  const blend = (channel: number) => {
    const top = data[topLeft + channel] + (data[topRight + channel] - data[topLeft + channel]) * fx
    const bottom = data[bottomLeft + channel] + (data[bottomRight + channel] - data[bottomLeft + channel]) * fx
    return top + (bottom - top) * fy
  }
  return [blend(0), blend(1), blend(2), alpha]
}

function blendSourceOver(
  destination: Uint8ClampedArray,
  offset: number,
  sourceRed: number,
  sourceGreen: number,
  sourceBlue: number,
  sourceAlpha: number,
): void {
  const destinationAlpha = destination[offset + 3] / 255
  const alpha = sourceAlpha / 255
  const outputAlpha = alpha + destinationAlpha * (1 - alpha)
  if (outputAlpha <= 0) {
    destination[offset] = 0
    destination[offset + 1] = 0
    destination[offset + 2] = 0
    destination[offset + 3] = 0
    return
  }
  destination[offset] = Math.round(
    (sourceRed * alpha + destination[offset] * destinationAlpha * (1 - alpha)) / outputAlpha,
  )
  destination[offset + 1] = Math.round(
    (sourceGreen * alpha + destination[offset + 1] * destinationAlpha * (1 - alpha)) / outputAlpha,
  )
  destination[offset + 2] = Math.round(
    (sourceBlue * alpha + destination[offset + 2] * destinationAlpha * (1 - alpha)) / outputAlpha,
  )
  destination[offset + 3] = Math.round(outputAlpha * 255)
}

export function compositeImageEditRegion(
  source: Uint8ClampedArray,
  image: ImagePixelSize,
  edited: Uint8ClampedArray,
  editedSize: ImagePixelSize,
  region: ResolvedImageRegion,
  options: ImageRegionCompositeOptions = {},
): ImageRegionCompositeResult {
  if (source.length !== image.width * image.height * 4) {
    throw new ImageRegionError('source-decode-failed', 'Source pixel buffer size does not match dimensions')
  }
  if (edited.length !== editedSize.width * editedSize.height * 4) {
    throw new ImageRegionError('result-decode-failed', 'Edited pixel buffer size does not match dimensions')
  }
  if (!Number.isSafeInteger(region.x) || !Number.isSafeInteger(region.y)
    || !Number.isSafeInteger(region.width) || !Number.isSafeInteger(region.height)
    || region.width <= 0 || region.height <= 0
    || region.x < 0 || region.y < 0
    || region.x + region.width > image.width || region.y + region.height > image.height) {
    throw new ImageRegionError('selection-out-of-bounds', 'Resolved region is outside the source image')
  }
  if (options.mask && options.mask.length !== editedSize.width * editedSize.height) {
    throw new ImageRegionError('invalid-selection', 'Coverage mask size does not match the edited image')
  }
  const output = options.mutateSource
    ? source
    : new Uint8ClampedArray(source)
  const sameSize = editedSize.width === region.width && editedSize.height === region.height
  const feather = Math.max(0, options.feather ?? 0)
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const target = ((region.y + y) * image.width + region.x + x) * 4
      const sampleX = sameSize ? x : ((x + 0.5) * editedSize.width) / region.width - 0.5
      const sampleY = sameSize ? y : ((y + 0.5) * editedSize.height) / region.height - 0.5
      let red: number
      let green: number
      let blue: number
      let alpha: number
      if (sameSize) {
        const sourceOffset = (y * editedSize.width + x) * 4
        red = edited[sourceOffset]
        green = edited[sourceOffset + 1]
        blue = edited[sourceOffset + 2]
        alpha = edited[sourceOffset + 3]
      } else {
        ;[red, green, blue, alpha] = sampleBilinear(edited, editedSize.width, editedSize.height, sampleX, sampleY)
      }
      let coverage = 1
      if (options.mask) {
        const maskX = sameSize ? x : Math.max(0, Math.min(editedSize.width - 1, Math.round(sampleX)))
        const maskY = sameSize ? y : Math.max(0, Math.min(editedSize.height - 1, Math.round(sampleY)))
        coverage *= options.mask[maskY * editedSize.width + maskX] / 255
      }
      if (feather > 0) {
        const distance = Math.min(x + 0.5, region.width - x - 0.5, y + 0.5, region.height - y - 0.5)
        coverage *= smoothstep(0, feather, distance)
      }
      if (coverage <= 0 || alpha <= 0) continue
      blendSourceOver(output, target, red, green, blue, alpha * coverage)
    }
  }
  return { data: output, width: image.width, height: image.height, region }
}

export function applyImageEditRegion(
  source: Uint8ClampedArray,
  image: ImagePixelSize,
  edited: Uint8ClampedArray,
  editedSize: ImagePixelSize,
  selection: ImageEditSelectionInput,
  options: ImageRegionCompositeOptions & { allowPartial?: boolean } = {},
): ImageRegionCompositeResult {
  const region = resolveImageEditRegion(selection, image, { allowPartial: options.allowPartial })
  return compositeImageEditRegion(source, image, edited, editedSize, region, {
    ...options,
    feather: options.feather ?? selection.feather,
  })
}

export interface ImageViewportMapping {
  imageWidth: number
  imageHeight: number
  viewportWidth: number
  viewportHeight: number
  /** Additional CSS-pixel zoom applied after contain fitting. */
  zoom?: number
  /** Clockwise display rotation in degrees. */
  rotation?: number
  /** Additional translation in CSS pixels. */
  translateX?: number
  translateY?: number
  devicePixelRatio?: number
  pointSpace?: 'css' | 'device'
}

export interface ViewportPoint {
  x: number
  y: number
}

export function mapViewportPointToImagePoint(
  point: ViewportPoint,
  mapping: ImageViewportMapping,
  options: { clamp?: boolean } = {},
): ViewportPoint {
  if (!finiteNumber(point?.x) || !finiteNumber(point?.y)
    || !finiteNumber(mapping?.imageWidth) || !finiteNumber(mapping.imageHeight)
    || !finiteNumber(mapping.viewportWidth) || !finiteNumber(mapping.viewportHeight)
    || mapping.imageWidth <= 0 || mapping.imageHeight <= 0
    || mapping.viewportWidth <= 0 || mapping.viewportHeight <= 0) {
    throw new ImageRegionError('invalid-selection', 'Viewport mapping requires positive finite dimensions')
  }
  const devicePixelRatio = mapping.devicePixelRatio ?? 1
  if (!finiteNumber(devicePixelRatio) || devicePixelRatio <= 0) {
    throw new ImageRegionError('invalid-selection', 'devicePixelRatio must be a positive number')
  }
  const divisor = mapping.pointSpace === 'device' ? devicePixelRatio : 1
  const zoom = mapping.zoom ?? 1
  if (!finiteNumber(zoom) || zoom <= 0) {
    throw new ImageRegionError('invalid-selection', 'zoom must be a positive number')
  }
  const rotationRadians = ((mapping.rotation ?? 0) * Math.PI) / 180
  const fitScale = Math.min(
    mapping.viewportWidth / mapping.imageWidth,
    mapping.viewportHeight / mapping.imageHeight,
  )
  const scale = fitScale * zoom
  let dx = point.x / divisor - mapping.viewportWidth / 2 - (mapping.translateX ?? 0)
  let dy = point.y / divisor - mapping.viewportHeight / 2 - (mapping.translateY ?? 0)
  if (rotationRadians !== 0) {
    const cos = Math.cos(rotationRadians)
    const sin = Math.sin(rotationRadians)
    const rotatedX = dx * cos + dy * sin
    const rotatedY = -dx * sin + dy * cos
    dx = rotatedX
    dy = rotatedY
  }
  let imageX = mapping.imageWidth / 2 + dx / scale
  let imageY = mapping.imageHeight / 2 + dy / scale
  if (options.clamp) {
    imageX = Math.max(0, Math.min(mapping.imageWidth, imageX))
    imageY = Math.max(0, Math.min(mapping.imageHeight, imageY))
  }
  return { x: imageX, y: imageY }
}

export function mapViewportDragToImageSelection(
  start: ViewportPoint,
  end: ViewportPoint,
  mapping: ImageViewportMapping,
): ImageEditSelection {
  const first = mapViewportPointToImagePoint(start, mapping, { clamp: true })
  const second = mapViewportPointToImagePoint(end, mapping, { clamp: true })
  const x = Math.min(first.x, second.x)
  const y = Math.min(first.y, second.y)
  const width = Math.abs(second.x - first.x)
  const height = Math.abs(second.y - first.y)
  if (width <= 0 || height <= 0) {
    throw new ImageRegionError('empty-selection', 'Viewport drag does not cover an image pixel')
  }
  return {
    x,
    y,
    width,
    height,
    unit: 'pixel',
  }
}

export function normalizeExifOrientation(value: unknown): 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 {
  const numeric = typeof value === 'string' ? Number(value) : value
  return typeof numeric === 'number' && Number.isInteger(numeric) && numeric >= 1 && numeric <= 8
    ? (numeric as 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8)
    : 1
}

export function orientedImageDimensions(
  width: number,
  height: number,
  orientation: unknown,
): ImagePixelSize {
  const normalized = normalizeExifOrientation(orientation)
  return normalized >= 5 ? { width: height, height: width } : { width, height }
}

export function orientRgbaPixels(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  orientation: unknown,
): { data: Uint8ClampedArray; width: number; height: number } {
  const normalized = normalizeExifOrientation(orientation)
  if (normalized === 1) return { data, width, height }
  const target = normalized >= 5 ? { width: height, height: width } : { width, height }
  const output = new Uint8ClampedArray(target.width * target.height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let targetX: number
      let targetY: number
      switch (normalized) {
        case 2: targetX = width - 1 - x; targetY = y; break
        case 3: targetX = width - 1 - x; targetY = height - 1 - y; break
        case 4: targetX = x; targetY = height - 1 - y; break
        case 5: targetX = y; targetY = x; break
        case 6: targetX = height - 1 - y; targetY = x; break
        case 7: targetX = height - 1 - y; targetY = width - 1 - x; break
        default: targetX = y; targetY = width - 1 - x; break
      }
      const sourceOffset = (y * width + x) * 4
      const targetOffset = (targetY * target.width + targetX) * 4
      output[targetOffset] = data[sourceOffset]
      output[targetOffset + 1] = data[sourceOffset + 1]
      output[targetOffset + 2] = data[sourceOffset + 2]
      output[targetOffset + 3] = data[sourceOffset + 3]
    }
  }
  return { data: output, ...target }
}

export function isPngImageInput(input: ImageInputRef): boolean {
  const bytes = decodeBase64Bytes(input.b64)
  return detectImageMimeType(bytes) === 'image/png'
}

export async function decodePngImageInput(input: ImageInputRef) {
  try {
    return await decodePng(decodeBase64Bytes(input.b64))
  } catch (error) {
    throw new ImageRegionError(
      'source-decode-failed',
      `Failed to decode source image: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export async function encodeEditedPng(
  width: number,
  height: number,
  data: Uint8ClampedArray,
): Promise<ImageInputRef> {
  return encodePngImageInput(width, height, data)
}
