const { decodePng } = require('@prompt-optimizer/core');

/**
 * Native Electron decode hook for local image edits. Re-encoding through
 * nativeImage makes JPEG/PNG/WebP sources share the portable PNG pixel decoder
 * while Chromium applies EXIF orientation during native decoding.
 */
function createElectronImagePixelCodec(nativeImage) {
  return {
    async decode(input) {
      if (!input || typeof input.b64 !== 'string' || !input.b64.trim()) {
        throw new Error('Source image data is empty');
      }
      const mimeType = input.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
      const source = input.b64.startsWith('data:')
        ? input.b64
        : `data:${mimeType};base64,${input.b64}`;
      const image = nativeImage.createFromDataURL(source);
      if (image.isEmpty()) throw new Error('Native image decoder returned no pixels');
      const png = image.toPNG();
      if (!png || png.length === 0) throw new Error('Native image decoder could not encode pixels');
      return await decodePng(new Uint8Array(png));
    },
  };
}

module.exports = { createElectronImagePixelCodec };
