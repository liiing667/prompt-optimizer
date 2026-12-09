import { describe, expect, it } from 'vitest'
import {
  applyImageEditRegion,
  compositeImageEditRegion,
  mapViewportDragToImageSelection,
  normalizeImageEditSelection,
  orientRgbaPixels,
  resolveImageEditRegion,
  ImageRegionError,
} from '../../../src/services/image/region-edit'
import {
  decodeBase64Bytes,
  decodePng,
  encodeBase64Bytes,
  encodePngRgba,
} from '../../../src/services/image/png-codec'

function fixture(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      data[offset] = x * 7
      data[offset + 1] = y * 9
      data[offset + 2] = (x + y) * 5
      data[offset + 3] = x === 0 ? 128 : 255
    }
  }
  return { data, width, height }
}

describe('image region editing', () => {
  it('round-trips PNG pixels and alpha without changes', async () => {
    const source = fixture(9, 7)
    const encoded = await encodePngRgba(source.width, source.height, source.data)
    const decoded = await decodePng(decodeBase64Bytes(encodeBase64Bytes(encoded)))
    expect(decoded.width).toBe(source.width)
    expect(decoded.height).toBe(source.height)
    expect(Array.from(decoded.data)).toEqual(Array.from(source.data))
  })

  it('keeps every decoded pixel outside the selection', () => {
    const source = fixture(20, 16)
    const patch = new Uint8ClampedArray(4 * 6 * 4)
    for (let index = 0; index < patch.length; index += 4) {
      patch[index] = 255
      patch[index + 3] = 255
    }
    const result = applyImageEditRegion(source.data, source, patch, { width: 4, height: 6 }, {
      x: 3, y: 2, width: 4, height: 6, unit: 'pixel',
    })
    expect(result.region).toMatchObject({ x: 3, y: 2, width: 4, height: 6, clipped: false })
    for (let y = 0; y < source.height; y += 1) {
      for (let x = 0; x < source.width; x += 1) {
        const inside = x >= 3 && x < 7 && y >= 2 && y < 8
        if (inside) continue
        const offset = (y * source.width + x) * 4
        expect(result.data[offset]).toBe(source.data[offset])
        expect(result.data[offset + 1]).toBe(source.data[offset + 1])
        expect(result.data[offset + 2]).toBe(source.data[offset + 2])
        expect(result.data[offset + 3]).toBe(source.data[offset + 3])
      }
    }
  })

  it('composites transparent edited pixels with source-over alpha', () => {
    const source = fixture(4, 4)
    const patch = new Uint8ClampedArray(4 * 4 * 4)
    for (let index = 0; index < patch.length; index += 4) {
      patch[index + 3] = 96
    }
    const result = compositeImageEditRegion(source.data, source, patch, { width: 4, height: 4 }, {
      x: 0, y: 0, width: 4, height: 4, requested: { x: 0, y: 0, width: 4, height: 4 },
      clipped: false, partial: false,
    })
    expect(Number(result.data[3])).toBeGreaterThan(96)
    expect(Number(result.data[3])).toBeLessThan(255)
  })

  it('uses a soft coverage edge when feathering is requested', () => {
    const source = fixture(12, 12)
    const patch = new Uint8ClampedArray(8 * 8 * 4)
    for (let index = 0; index < patch.length; index += 4) {
      patch[index] = 255
      patch[index + 3] = 255
    }
    const result = applyImageEditRegion(source.data, source, patch, { width: 8, height: 8 }, {
      x: 2, y: 2, width: 8, height: 8, feather: 3,
    })
    const edge = ((2 * 12) + 2) * 4
    const center = ((6 * 12) + 6) * 4
    expect(result.data[edge]).not.toBe(255)
    expect(result.data[center]).toBe(255)
    expect(result.data[edge + 3]).toBe(255)
  })

  it('reports empty, out-of-bounds, and partially clipped selections explicitly', () => {
    const image = { width: 10, height: 8 }
    expect(() => normalizeImageEditSelection({ x: 2, y: 2, width: 0, height: 3 }))
      .toThrow(ImageRegionError)
    try {
      resolveImageEditRegion({ x: 30, y: 20, width: 4, height: 4 }, image)
      throw new Error('expected out-of-bounds selection to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(ImageRegionError)
      expect((error as ImageRegionError).code).toBe('selection-out-of-bounds')
    }
    expect(resolveImageEditRegion({ x: -2, y: -1, width: 5, height: 4 }, image)).toMatchObject({
      x: 0, y: 0, width: 3, height: 3, clipped: true, partial: true,
    })
  })

  it('accepts normalized and shorthand selection aliases', () => {
    expect(resolveImageEditRegion({
      x: 0.25, y: 0.25, w: 0.5, h: 0.5, normalized: true,
    }, { width: 100, height: 80 })).toMatchObject({
      x: 25, y: 20, width: 50, height: 40,
    })
    expect(resolveImageEditRegion({
      left: 4, top: 3, right: 14, bottom: 11,
    }, { width: 100, height: 80 })).toMatchObject({
      x: 4, y: 3, width: 10, height: 8,
    })
  })

  it('maps rotated, zoomed, and high-DPI viewport drags back to source pixels', () => {
    const mapping = {
      imageWidth: 100,
      imageHeight: 80,
      viewportWidth: 200,
      viewportHeight: 160,
      zoom: 1,
      rotation: 0,
      devicePixelRatio: 2,
      pointSpace: 'device' as const,
    }
    const selection = mapViewportDragToImageSelection({ x: 0, y: 0 }, { x: 400, y: 320 }, mapping)
    expect(selection).toMatchObject({ x: 0, y: 0, width: 100, height: 80, unit: 'pixel' })

    const rotated = mapViewportDragToImageSelection(
      { x: 50, y: 0 },
      { x: 150, y: 160 },
      { ...mapping, pointSpace: 'css', rotation: 90 },
    )
    expect(rotated.width).toBeGreaterThan(0)
    expect(rotated.height).toBeGreaterThan(0)
  })

  it('applies EXIF orientation before exposing the coordinate system', () => {
    const source = fixture(3, 2)
    const oriented = orientRgbaPixels(source.data, 3, 2, 6)
    expect(oriented.width).toBe(2)
    expect(oriented.height).toBe(3)
    expect(oriented.data.length).toBe(source.data.length)
  })
})
