import type { DecodedImagePixels, ImageInputRef, ImagePixelCodec } from './types'
import {
  decodeBase64Bytes,
  decodePng,
  detectImageMimeType,
  encodeBase64Bytes,
  encodePngImageInput,
  stripDataUrlPrefix,
} from './png-codec'
import { ImageRegionError } from './region-edit'
import { DEFAULT_IMAGE_INPUT_POLICY, estimateBase64Bytes } from './input-normalizer'

function browserCanvasAvailable(): boolean {
  return typeof createImageBitmap === 'function'
    && (typeof document !== 'undefined' || typeof OffscreenCanvas !== 'undefined')
}

async function bitmapToPixels(bitmap: ImageBitmap): Promise<DecodedImagePixels> {
  const width = bitmap.width
  const height = bitmap.height
  if (!width || !height) throw new Error('Decoded image has no pixels')
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('Canvas 2D context is unavailable')
    context.drawImage(bitmap, 0, 0)
    const image = context.getImageData(0, 0, width, height)
    return { width, height, data: image.data, mimeType: 'image/png' }
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('OffscreenCanvas 2D context is unavailable')
    context.drawImage(bitmap, 0, 0)
    const image = context.getImageData(0, 0, width, height)
    return { width, height, data: image.data, mimeType: 'image/png' }
  }
  throw new Error('Canvas pixel access is unavailable')
}

async function decodeWithBrowser(input: ImageInputRef, mimeType: string): Promise<DecodedImagePixels> {
  const bytes = decodeBase64Bytes(input.b64)
  const blob = new Blob([bytes as unknown as BlobPart], { type: mimeType || 'application/octet-stream' })
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image', premultiplyAlpha: 'none' })
  } catch {
    bitmap = await createImageBitmap(blob)
  }
  try {
    return await bitmapToPixels(bitmap)
  } finally {
    bitmap.close()
  }
}

async function decodeWithOptionalSharp(input: ImageInputRef): Promise<DecodedImagePixels> {
  interface SharpOutput {
    data: Uint8Array
    info: { width: number; height: number }
  }
  interface SharpPipeline {
    rotate(): SharpPipeline
    ensureAlpha(): SharpPipeline
    raw(): SharpPipeline
    toBuffer(options: Record<string, unknown>): Promise<SharpOutput>
  }
  type SharpFactory = (input: Uint8Array, options?: Record<string, unknown>) => SharpPipeline
  // Keep the native dependency optional: browser and Electron paths never load
  // it, while the standalone MCP Node runtime can use it when installed.
  const dynamicImport = new Function(
    'specifier',
    'return import(specifier)',
  ) as (specifier: string) => Promise<unknown>
  const sharpModule = await dynamicImport('sharp') as { default?: SharpFactory }
  const create = sharpModule.default
  if (!create) throw new Error('Sharp module has no factory export')
  const output = await create(decodeBase64Bytes(input.b64), { failOn: 'none' })
    .rotate()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  if (!output?.info?.width || !output.info.height) throw new Error('Native image decoder returned no pixels')
  return {
    width: output.info.width,
    height: output.info.height,
    data: new Uint8ClampedArray(output.data),
    mimeType: 'image/png',
  }
}

/**
 * Decode the exact image bytes supplied by the caller. PNG is decoded by the
 * portable codec so browser and MCP paths use identical pixel semantics;
 * other formats use the browser decoder (which applies EXIF orientation) or an
 * injected native codec.
 */
export async function decodeImagePixelsForEdit(
  input: ImageInputRef,
  codec?: ImagePixelCodec,
): Promise<DecodedImagePixels> {
  if (!input || typeof input.b64 !== 'string' || !input.b64.trim()) {
    throw new ImageRegionError('source-decode-failed', 'Source image data is empty')
  }
  const bytes = decodeBase64Bytes(input.b64)
  const mimeType = detectImageMimeType(bytes)
    ?? (input.mimeType?.startsWith('data:') ? undefined : input.mimeType)
    ?? 'image/png'
  try {
    if (mimeType === 'image/png') {
      const decoded = await decodePng(bytes)
      return { ...decoded, mimeType: 'image/png' }
    }
  } catch (error) {
    if (browserCanvasAvailable()) {
      try {
        return await decodeWithBrowser(input, mimeType)
      } catch {
        // Fall through to the native codec or the structured decode error.
      }
    }
    if (codec) {
      try {
        return await codec.decode(input)
      } catch (codecError) {
        throw new ImageRegionError(
          'source-decode-failed',
          `Failed to decode source image: ${codecError instanceof Error ? codecError.message : String(codecError)}`,
        )
      }
    }
    throw new ImageRegionError(
      'source-decode-failed',
      `Failed to decode source image: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (browserCanvasAvailable()) {
    try {
      return await decodeWithBrowser(input, mimeType)
    } catch (error) {
      throw new ImageRegionError(
        'source-decode-failed',
        `Failed to decode source image: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  try {
    return await decodeWithOptionalSharp(input)
  } catch {
    // Fall through to the injected codec or an explicit unsupported-format error.
  }
  if (codec) {
    try {
      return await codec.decode(input)
    } catch (error) {
      throw new ImageRegionError(
        'source-decode-failed',
        `Failed to decode source image: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  throw new ImageRegionError(
    'unsupported-source',
    `Image format ${mimeType} needs a browser canvas or a native image codec for local editing`,
  )
}

export async function resolveImageResultInput(
  result: { b64?: string; url?: string; mimeType?: string },
): Promise<ImageInputRef> {
  if (typeof result.b64 === 'string' && result.b64.trim()) {
    return {
      b64: stripDataUrlPrefix(result.b64),
      mimeType: result.mimeType,
    }
  }
  if (typeof result.url !== 'string' || !result.url.trim()) {
    throw new ImageRegionError('result-decode-failed', 'Image model returned no image data')
  }
  if (result.url.startsWith('data:')) {
    return { b64: stripDataUrlPrefix(result.url), mimeType: result.mimeType }
  }
  if (typeof fetch !== 'function') {
    throw new ImageRegionError('result-decode-failed', 'Fetch is unavailable for URL image results')
  }
  let response: Response
  try {
    response = await fetch(result.url)
  } catch (error) {
    throw new ImageRegionError(
      'result-decode-failed',
      `Failed to fetch generated image: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (response.ok === false) {
    throw new ImageRegionError('result-decode-failed', `Failed to fetch generated image: ${response.status}`)
  }
  let buffer: ArrayBuffer
  try {
    buffer = await response.arrayBuffer()
  } catch (error) {
    throw new ImageRegionError(
      'result-decode-failed',
      `Failed to read generated image: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const bytes = new Uint8Array(buffer)
  return {
    b64: encodeBase64Bytes(bytes),
    mimeType: result.mimeType || detectImageMimeType(bytes) || response.headers?.get('content-type')?.split(';')[0],
  }
}

function scaleRgbaBilinear(
  source: Uint8ClampedArray,
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
): Uint8ClampedArray {
  if (targetWidth === sourceWidth && targetHeight === sourceHeight) {
    return source
  }
  const output = new Uint8ClampedArray(targetWidth * targetHeight * 4)
  const scaleX = sourceWidth / targetWidth
  const scaleY = sourceHeight / targetHeight
  for (let y = 0; y < targetHeight; y += 1) {
    const sampleY = Math.max(0, (y + 0.5) * scaleY - 0.5)
    const y0 = Math.min(sourceHeight - 1, Math.floor(sampleY))
    const y1 = Math.min(sourceHeight - 1, y0 + 1)
    const fy = sampleY - y0
    for (let x = 0; x < targetWidth; x += 1) {
      const sampleX = Math.max(0, (x + 0.5) * scaleX - 0.5)
      const x0 = Math.min(sourceWidth - 1, Math.floor(sampleX))
      const x1 = Math.min(sourceWidth - 1, x0 + 1)
      const fx = sampleX - x0
      const topLeft = (y0 * sourceWidth + x0) * 4
      const topRight = (y0 * sourceWidth + x1) * 4
      const bottomLeft = (y1 * sourceWidth + x0) * 4
      const bottomRight = (y1 * sourceWidth + x1) * 4
      const target = (y * targetWidth + x) * 4
      for (let channel = 0; channel < 4; channel += 1) {
        const top = source[topLeft + channel] + (source[topRight + channel] - source[topLeft + channel]) * fx
        const bottom = source[bottomLeft + channel] + (source[bottomRight + channel] - source[bottomLeft + channel]) * fx
        output[target + channel] = Math.round(top + (bottom - top) * fy)
      }
    }
  }
  return output
}

export interface PreparedEditCrop {
  input: ImageInputRef
  width: number
  height: number
  /** Working crop scale relative to the confirmed source selection. */
  scale: number
}

/**
 * Encode the selected crop within the same worker limits used by normal image
 * input preparation. The source pixels are never altered; only the model-facing
 * crop may be downscaled when it exceeds the configured working limits.
 */
export async function prepareEditCropForModel(
  crop: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<PreparedEditCrop> {
  const maxDimension = DEFAULT_IMAGE_INPUT_POLICY.maxDimension
  const maxBytes = DEFAULT_IMAGE_INPUT_POLICY.maxOutputBytes
  const initialScale = Math.min(1, maxDimension / Math.max(width, height))
  let workingWidth = Math.max(1, Math.round(width * initialScale))
  let workingHeight = Math.max(1, Math.round(height * initialScale))
  let working = scaleRgbaBilinear(crop, width, height, workingWidth, workingHeight)
  let scale = workingWidth / width
  let input = await encodePngImageInput(workingWidth, workingHeight, working)
  for (let attempt = 0; attempt < DEFAULT_IMAGE_INPUT_POLICY.maxAttempts; attempt += 1) {
    if (estimateBase64Bytes(input.b64) <= maxBytes) {
      return { input, width: workingWidth, height: workingHeight, scale }
    }
    const ratio = Math.min(0.9, Math.max(0.5, Math.sqrt(maxBytes / estimateBase64Bytes(input.b64)) * 0.92))
    const nextWidth = Math.max(1, Math.round(workingWidth * ratio))
    const nextHeight = Math.max(1, Math.round(workingHeight * ratio))
    if ((nextWidth === workingWidth && nextHeight === workingHeight)
      || (workingWidth <= DEFAULT_IMAGE_INPUT_POLICY.minDimension
        && workingHeight <= DEFAULT_IMAGE_INPUT_POLICY.minDimension)) {
      break
    }
    workingWidth = nextWidth
    workingHeight = nextHeight
    scale = workingWidth / width
    working = scaleRgbaBilinear(crop, width, height, workingWidth, workingHeight)
    input = await encodePngImageInput(workingWidth, workingHeight, working)
  }
  throw new ImageRegionError(
    'source-decode-failed',
    'Selected crop could not be encoded within the image input budget',
    { width, height },
  )
}
