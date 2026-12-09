import type { ImageInputRef } from './types'

export interface PngImagePixels {
  width: number
  height: number
  /** Straight (non-premultiplied) RGBA bytes, row-major. */
  data: Uint8ClampedArray
  mimeType: string
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

const ADAM7_PASSES = [
  { x: 0, y: 0, dx: 8, dy: 8 },
  { x: 4, y: 0, dx: 8, dy: 8 },
  { x: 0, y: 4, dx: 4, dy: 8 },
  { x: 2, y: 0, dx: 4, dy: 4 },
  { x: 0, y: 2, dx: 2, dy: 4 },
  { x: 1, y: 0, dx: 2, dy: 2 },
  { x: 0, y: 1, dx: 1, dy: 2 },
] as const

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]
  let length = 0
  for (const part of parts) length += part.length
  const output = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.length
  }
  return output
}

export function stripDataUrlPrefix(value: string): string {
  if (!value.startsWith('data:')) return value
  const comma = value.indexOf(',')
  return comma >= 0 ? value.slice(comma + 1) : value
}

export function decodeBase64Bytes(value: string): Uint8Array {
  const base64 = stripDataUrlPrefix(value)
  if (!base64) return new Uint8Array()
  if (typeof atob === 'function') {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  }
  throw new Error('Base64 decoding is unavailable')
}

export function encodeBase64Bytes(bytes: Uint8Array): string {
  if (typeof btoa !== 'function') {
    throw new Error('Base64 encoding is unavailable')
  }
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

async function inflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('PNG decompression is unavailable')
  }
  const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/octet-stream' })
  const stream = blob.stream().pipeThrough(new DecompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function deflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('PNG compression is unavailable')
  }
  const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/octet-stream' })
  const stream = blob.stream().pipeThrough(new CompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

interface PngHeader {
  width: number
  height: number
  bitDepth: number
  colorType: number
  interlace: number
}

interface PngPalette {
  entries: Uint8Array
  alpha: Uint8Array | null
}

function readHeader(bytes: Uint8Array): PngHeader {
  if (bytes.length < 33 || !PNG_SIGNATURE.every((value, index) => bytes[index] === value)) {
    throw new Error('Not a PNG image')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset)
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    if (type === 'IHDR') {
      const width = view.getUint32(offset + 8)
      const height = view.getUint32(offset + 12)
      const bitDepth = bytes[offset + 16]
      const colorType = bytes[offset + 17]
      const compression = bytes[offset + 18]
      const filter = bytes[offset + 19]
      const interlace = bytes[offset + 20]
      if (!width || !height || compression !== 0 || filter !== 0) throw new Error('Invalid PNG header')
      if (width * height > 64 * 1024 * 1024) throw new Error('PNG dimensions exceed the local edit pixel budget')
      if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error('Unsupported PNG color type')
      if (![1, 2, 4, 8, 16].includes(bitDepth)) throw new Error('Unsupported PNG bit depth')
      return { width, height, bitDepth, colorType, interlace }
    }
    offset += 12 + length
  }
  throw new Error('PNG header is missing')
}

function parsePalette(bytes: Uint8Array): PngPalette {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let entries: Uint8Array | null = null
  let alpha: Uint8Array | null = null
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset)
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    if (type === 'PLTE') {
      entries = bytes.slice(offset + 8, offset + 8 + length)
    } else if (type === 'tRNS' && !alpha) {
      alpha = bytes.slice(offset + 8, offset + 8 + length)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }
  return { entries: entries ?? new Uint8Array(), alpha }
}

function parseTransparency(bytes: Uint8Array): Uint8Array | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset)
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    if (type === 'tRNS') return bytes.slice(offset + 8, offset + 8 + length)
    if (type === 'IDAT' || type === 'IEND') break
    offset += 12 + length
  }
  return null
}

function collectImageData(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  const idat: Uint8Array[] = []
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset)
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    if (type === 'IDAT') idat.push(bytes.slice(offset + 8, offset + 8 + length))
    if (type === 'IEND') break
    offset += 12 + length
  }
  if (idat.length === 0) throw new Error('PNG image data is missing')
  return concatBytes(idat)
}

function paeth(left: number, above: number, upperLeft: number): number {
  const estimate = left + above - upperLeft
  const leftDistance = Math.abs(estimate - left)
  const aboveDistance = Math.abs(estimate - above)
  const upperLeftDistance = Math.abs(estimate - upperLeft)
  if (leftDistance <= aboveDistance && leftDistance <= upperLeftDistance) return left
  return aboveDistance <= upperLeftDistance ? above : upperLeft
}

function unfilterScanlines(
  raw: Uint8Array,
  _width: number,
  height: number,
  bytesPerPixel: number,
  bytesPerRow: number,
  start = 0,
  rowCount = height,
): Uint8Array {
  const output = new Uint8Array(rowCount * bytesPerRow)
  let sourceOffset = start
  for (let row = 0; row < rowCount; row += 1) {
    const filter = raw[sourceOffset]
    sourceOffset += 1
    const rowOffset = row * bytesPerRow
    const previousOffset = row === 0 ? -1 : rowOffset - bytesPerRow
    for (let column = 0; column < bytesPerRow; column += 1) {
      const value = raw[sourceOffset + column]
      const left = column >= bytesPerPixel ? output[rowOffset + column - bytesPerPixel] : 0
      const above = previousOffset >= 0 ? output[previousOffset + column] : 0
      const upperLeft = previousOffset >= 0 && column >= bytesPerPixel
        ? output[previousOffset + column - bytesPerPixel]
        : 0
      let reconstructed: number
      switch (filter) {
        case 0: reconstructed = value; break
        case 1: reconstructed = value + left; break
        case 2: reconstructed = value + above; break
        case 3: reconstructed = value + ((left + above) >> 1); break
        case 4: reconstructed = value + paeth(left, above, upperLeft); break
        default: throw new Error(`Unsupported PNG filter: ${filter}`)
      }
      output[rowOffset + column] = reconstructed & 0xff
    }
    sourceOffset += bytesPerRow
  }
  return output
}

function sampleToByte(value: number, bitDepth: number, maxValue: number): number {
  if (bitDepth === 16) return value
  if (bitDepth === 8) return value
  return Math.round((value * 255) / maxValue)
}

function readSample(
  row: Uint8Array,
  rowOffset: number,
  pixelIndex: number,
  channel: number,
  channels: number,
  bitDepth: number,
): number {
  if (bitDepth === 8) return row[rowOffset + pixelIndex * channels + channel]
  if (bitDepth === 16) {
    const byteOffset = rowOffset + (pixelIndex * channels + channel) * 2
    return row[byteOffset]
  }
  const bitsPerPixel = channels * bitDepth
  const bitOffset = pixelIndex * bitsPerPixel + channel * bitDepth
  const byteOffset = rowOffset + Math.floor(bitOffset / 8)
  const shift = 8 - bitDepth - (bitOffset % 8)
  return (row[byteOffset] >> shift) & ((1 << bitDepth) - 1)
}

function expandSamplesToRgba(
  scanlines: Uint8Array,
  width: number,
  height: number,
  header: PngHeader,
  palette: PngPalette,
  transparency: Uint8Array | null,
): Uint8ClampedArray {
  const channels = header.colorType === 0 ? 1
    : header.colorType === 2 ? 3
      : header.colorType === 3 ? 1
        : header.colorType === 4 ? 2 : 4
  const maxValue = (1 << Math.min(header.bitDepth, 16)) - 1
  const rowBytes = Math.ceil((width * channels * header.bitDepth) / 8)
  const output = new Uint8ClampedArray(width * height * 4)
  const transparentGray = transparency && transparency.length >= 2
    ? new DataView(transparency.buffer, transparency.byteOffset, transparency.byteLength).getUint16(0)
    : null
  const transparentRgb = transparency && header.colorType === 2 && transparency.length >= 6
    ? new DataView(transparency.buffer, transparency.byteOffset, transparency.byteLength)
    : null
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * rowBytes
    for (let x = 0; x < width; x += 1) {
      const target = (y * width + x) * 4
      if (header.colorType === 3) {
        const index = readSample(scanlines, rowOffset, x, 0, channels, header.bitDepth)
        const source = index * 3
        output[target] = palette.entries[source] ?? 0
        output[target + 1] = palette.entries[source + 1] ?? 0
        output[target + 2] = palette.entries[source + 2] ?? 0
        output[target + 3] = palette.alpha?.[index] ?? 255
        continue
      }
      if (header.colorType === 0) {
        const grayValue = readSample(scanlines, rowOffset, x, 0, channels, header.bitDepth)
        const gray = sampleToByte(grayValue, header.bitDepth, maxValue)
        output[target] = gray
        output[target + 1] = gray
        output[target + 2] = gray
        output[target + 3] = transparentGray !== null && grayValue === transparentGray ? 0 : 255
        continue
      }
      if (header.colorType === 4) {
        const gray = sampleToByte(readSample(scanlines, rowOffset, x, 0, channels, header.bitDepth), header.bitDepth, maxValue)
        output[target] = gray
        output[target + 1] = gray
        output[target + 2] = gray
        output[target + 3] = sampleToByte(readSample(scanlines, rowOffset, x, 1, channels, header.bitDepth), header.bitDepth, maxValue)
        continue
      }
      const redValue = readSample(scanlines, rowOffset, x, 0, channels, header.bitDepth)
      const greenValue = readSample(scanlines, rowOffset, x, 1, channels, header.bitDepth)
      const blueValue = readSample(scanlines, rowOffset, x, 2, channels, header.bitDepth)
      output[target] = sampleToByte(redValue, header.bitDepth, maxValue)
      output[target + 1] = sampleToByte(greenValue, header.bitDepth, maxValue)
      output[target + 2] = sampleToByte(blueValue, header.bitDepth, maxValue)
      output[target + 3] = header.colorType === 6
        ? sampleToByte(readSample(scanlines, rowOffset, x, 3, channels, header.bitDepth), header.bitDepth, maxValue)
        : transparentRgb
          && transparentRgb.getUint16(0) === redValue
          && transparentRgb.getUint16(2) === greenValue
          && transparentRgb.getUint16(4) === blueValue
          ? 0
          : 255
    }
  }
  return output
}

export async function decodePng(bytes: Uint8Array): Promise<PngImagePixels> {
  const header = readHeader(bytes)
  const palette = header.colorType === 3 ? parsePalette(bytes) : { entries: new Uint8Array(), alpha: null }
  const transparency = parseTransparency(bytes)
  const inflated = await inflateZlib(collectImageData(bytes))
  const channels = header.colorType === 0 ? 1
    : header.colorType === 2 ? 3
      : header.colorType === 3 ? 1
        : header.colorType === 4 ? 2 : 4
  const bytesPerPixel = Math.max(1, Math.ceil((channels * header.bitDepth) / 8))
  const rowBytes = Math.ceil((header.width * channels * header.bitDepth) / 8)
  const output = new Uint8ClampedArray(header.width * header.height * 4)
  const place = (data: Uint8ClampedArray, startX: number, startY: number, stepX: number, stepY: number, passWidth: number, passHeight: number) => {
    for (let y = 0; y < passHeight; y += 1) {
      for (let x = 0; x < passWidth; x += 1) {
        const source = (y * passWidth + x) * 4
        const targetX = startX + x * stepX
        const targetY = startY + y * stepY
        if (targetX >= header.width || targetY >= header.height) continue
        const target = (targetY * header.width + targetX) * 4
        output[target] = data[source]
        output[target + 1] = data[source + 1]
        output[target + 2] = data[source + 2]
        output[target + 3] = data[source + 3]
      }
    }
  }
  if (header.interlace === 0) {
    const scanlines = unfilterScanlines(inflated, header.width, header.height, bytesPerPixel, rowBytes)
    return {
      width: header.width,
      height: header.height,
      data: expandSamplesToRgba(scanlines, header.width, header.height, header, palette, transparency),
      mimeType: 'image/png',
    }
  }
  let offset = 0
  for (const pass of ADAM7_PASSES) {
    const passWidth = Math.ceil((header.width - pass.x) / pass.dx)
    const passHeight = Math.ceil((header.height - pass.y) / pass.dy)
    if (passWidth <= 0 || passHeight <= 0) continue
    const passRowBytes = Math.ceil((passWidth * channels * header.bitDepth) / 8)
    const bytes = passHeight * (passRowBytes + 1)
    const scanlines = unfilterScanlines(inflated, passWidth, passHeight, bytesPerPixel, passRowBytes, offset, passHeight)
    place(expandSamplesToRgba(scanlines, passWidth, passHeight, { ...header, width: passWidth, height: passHeight }, palette, transparency), pass.x, pass.y, pass.dx, pass.dy, passWidth, passHeight)
    offset += bytes
  }
  return { width: header.width, height: header.height, data: output, mimeType: 'image/png' }
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new Uint8Array(4)
  for (let index = 0; index < 4; index += 1) typeBytes[index] = type.charCodeAt(index)
  const output = new Uint8Array(12 + data.length)
  const view = new DataView(output.buffer)
  view.setUint32(0, data.length)
  output.set(typeBytes, 4)
  output.set(data, 8)
  view.setUint32(8 + data.length, crc32(output.subarray(4, 8 + data.length)))
  return output
}

export async function encodePngRgba(
  width: number,
  height: number,
  rgba: Uint8ClampedArray,
  options: { filter?: 'none' | 'sub' } = {},
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new Error('Invalid PNG dimensions')
  }
  if (rgba.length !== width * height * 4) throw new Error('RGBA buffer size does not match dimensions')
  const filter = options.filter ?? 'none'
  const rowBytes = width * 4
  const raw = new Uint8Array(height * (rowBytes + 1))
  for (let y = 0; y < height; y += 1) {
    const rawOffset = y * (rowBytes + 1)
    raw[rawOffset] = filter === 'sub' ? 1 : 0
    const sourceOffset = y * rowBytes
    if (filter === 'none') {
      raw.set(rgba.subarray(sourceOffset, sourceOffset + rowBytes), rawOffset + 1)
      continue
    }
    for (let x = 0; x < rowBytes; x += 1) {
      const value = rgba[sourceOffset + x]
      const left = x >= 4 ? rgba[sourceOffset + x - 4] : 0
      raw[rawOffset + 1 + x] = (value - left) & 0xff
    }
  }
  const headerData = new Uint8Array(13)
  const headerView = new DataView(headerData.buffer)
  headerView.setUint32(0, width)
  headerView.setUint32(4, height)
  headerData[8] = 8
  headerData[9] = 6
  headerData[10] = 0
  headerData[11] = 0
  headerData[12] = 0
  const compressed = await deflateZlib(raw)
  return concatBytes([
    PNG_SIGNATURE,
    makeChunk('IHDR', headerData),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', new Uint8Array()),
  ])
}

export async function encodePngImageInput(
  width: number,
  height: number,
  rgba: Uint8ClampedArray,
): Promise<ImageInputRef> {
  const png = await encodePngRgba(width, height, rgba)
  return { b64: encodeBase64Bytes(png), mimeType: 'image/png' }
}

export function detectImageMimeType(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && PNG_SIGNATURE.every((value, index) => bytes[index] === value)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12
    && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return 'image/webp'
  if (bytes.length >= 6 && String.fromCharCode(...bytes.subarray(0, 6)) === 'GIF89a') return 'image/gif'
  if (bytes.length >= 6 && String.fromCharCode(...bytes.subarray(0, 6)) === 'GIF87a') return 'image/gif'
  return undefined
}
