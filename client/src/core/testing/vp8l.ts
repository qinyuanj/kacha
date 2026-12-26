// 测试用纯 TypeScript VP8L 解码器（RFC 9649 §3），用于从真实像素得到 ARGB，
// 不信任 VP8L 头的 alpha_is_used 提示位，也不依赖任何运行时或网络资源。
// 只服务测试夹具：拒绝超大图像和任何截断/非法码流，避免坏数据被当成透明或不透明。

const MAX_PIXELS = 16 * 1024 * 1024;
const MAX_CACHE_BITS = 11;
const CODE_LENGTH_ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;

// libwebp kCodeToPlane: 每个字节是 (yoffset << 4) | (8 - xoffset)。
const CODE_TO_PLANE = [
  0x18, 0x07, 0x17, 0x19, 0x28, 0x06, 0x27, 0x29, 0x16, 0x1a, 0x26, 0x2a,
  0x38, 0x05, 0x37, 0x39, 0x15, 0x1b, 0x36, 0x3a, 0x25, 0x2b, 0x48, 0x04,
  0x47, 0x49, 0x14, 0x1c, 0x35, 0x3b, 0x46, 0x4a, 0x24, 0x2c, 0x58, 0x45,
  0x4b, 0x34, 0x3c, 0x03, 0x57, 0x59, 0x13, 0x1d, 0x56, 0x5a, 0x23, 0x2d,
  0x44, 0x4c, 0x55, 0x5b, 0x33, 0x3d, 0x68, 0x02, 0x67, 0x69, 0x12, 0x1e,
  0x66, 0x6a, 0x22, 0x2e, 0x54, 0x5c, 0x43, 0x4d, 0x65, 0x6b, 0x32, 0x3e,
  0x78, 0x01, 0x77, 0x79, 0x53, 0x5d, 0x11, 0x1f, 0x64, 0x6c, 0x42, 0x4e,
  0x76, 0x7a, 0x21, 0x2f, 0x75, 0x7b, 0x31, 0x3f, 0x63, 0x6d, 0x52, 0x5e,
  0x00, 0x74, 0x7c, 0x41, 0x4f, 0x10, 0x20, 0x62, 0x6e, 0x30, 0x73, 0x7d,
  0x51, 0x5f, 0x40, 0x72, 0x7e, 0x61, 0x6f, 0x50, 0x71, 0x7f, 0x60, 0x70,
] as const;

export interface DecodedVp8l {
  width: number;
  height: number;
  /** 像素按扫描线排列的 32 位无符号 ARGB（A 在高 8 位）。 */
  argb: Uint32Array;
}

function corrupt(): never {
  throw new Error("corrupt vp8l bitstream");
}

class BitReader {
  private pos = 0;
  private readonly data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  readBits(count: number): number {
    if (count < 0 || count > 24) corrupt();
    if (this.pos + count > this.data.length * 8) corrupt();
    let value = 0;
    for (let i = 0; i < count; i++) {
      const bit = ((this.data[this.pos >> 3]! >>> (this.pos & 7)) & 1) << i;
      value |= bit;
      this.pos++;
    }
    return value >>> 0;
  }

  readBit(): number {
    return this.readBits(1);
  }
}

interface HuffNode {
  zero: HuffNode | null;
  one: HuffNode | null;
  symbol: number;
}

interface Huffman {
  /** 单叶码不消费比特，直接返回该符号。 */
  single: number;
  root: HuffNode | null;
}

function singleHuffman(symbol: number): Huffman {
  return { single: symbol, root: null };
}

function nextKey(key: number, len: number): number {
  let step = 1 << (len - 1);
  while (key & step) step >>>= 1;
  return step ? (key & (step - 1)) + step : key;
}

function buildHuffman(lengths: Uint8Array, alphabetSize: number): Huffman {
  let nonzero = 0;
  let single = -1;
  for (let symbol = 0; symbol < alphabetSize; symbol++) {
    const len = lengths[symbol]!;
    if (len > 15) corrupt();
    if (len > 0) {
      nonzero++;
      single = symbol;
    }
  }
  if (nonzero === 0) corrupt();
  if (nonzero === 1) return singleHuffman(single);

  // RFC 9649 §3.7.2.1：多叶码必须构成完整二叉树。
  let used = 0;
  for (let symbol = 0; symbol < alphabetSize; symbol++) {
    const len = lengths[symbol]!;
    if (len > 0) used += 1 << (15 - len);
  }
  if (used !== 1 << 15) corrupt();

  const root: HuffNode = { zero: null, one: null, symbol: -1 };
  let key = 0;
  for (let len = 1; len <= 15; len++) {
    for (let symbol = 0; symbol < alphabetSize; symbol++) {
      if (lengths[symbol] !== len) continue;
      let node = root;
      for (let i = 0; i < len; i++) {
        const bit = (key >>> i) & 1;
        let next = bit ? node.one : node.zero;
        if (!next) {
          next = { zero: null, one: null, symbol: -1 };
          if (bit) node.one = next;
          else node.zero = next;
        }
        node = next;
      }
      if (node.symbol !== -1 || node.zero || node.one) corrupt();
      node.symbol = symbol;
      key = nextKey(key, len);
    }
  }
  return { single: -1, root };
}

function readSymbol(tree: Huffman, br: BitReader): number {
  if (tree.single >= 0) return tree.single;
  let node = tree.root;
  if (!node) corrupt();
  while (node.symbol < 0) {
    node = br.readBit() ? node.one : node.zero;
    if (!node) corrupt();
  }
  return node.symbol;
}

function readHuffmanCode(br: BitReader, alphabetSize: number): Huffman {
  if (br.readBit()) {
    // 简单码：1 或 2 个叶符号，每个长度均为 1。
    const numSymbols = br.readBit() + 1;
    const firstIs8Bits = br.readBit();
    const symbols: number[] = [];
    const first = br.readBits(firstIs8Bits ? 8 : 1);
    if (first >= alphabetSize) corrupt();
    symbols.push(first);
    if (numSymbols === 2) {
      const second = br.readBits(8);
      if (second >= alphabetSize) corrupt();
      symbols.push(second);
    }
    if (symbols.length === 1 || symbols[0] === symbols[1]) return singleHuffman(symbols[0]!);
    // 规范码按符号值升序分配：bit 0 -> 较小符号，bit 1 -> 较大符号。
    const low = Math.min(symbols[0]!, symbols[1]!);
    const high = Math.max(symbols[0]!, symbols[1]!);
    const root: HuffNode = { zero: null, one: null, symbol: -1 };
    root.zero = { zero: null, one: null, symbol: low };
    root.one = { zero: null, one: null, symbol: high };
    return { single: -1, root };
  }

  const numCodeLengths = br.readBits(4) + 4;
  const codeLengthLengths = new Uint8Array(19);
  for (let i = 0; i < numCodeLengths; i++) {
    codeLengthLengths[CODE_LENGTH_ORDER[i]!] = br.readBits(3);
  }
  const codeLengthTree = buildHuffman(codeLengthLengths, 19);

  let maxSymbol = alphabetSize;
  if (br.readBit()) {
    const lengthBits = 2 + 2 * br.readBits(3);
    maxSymbol = 2 + br.readBits(lengthBits);
    if (maxSymbol > alphabetSize) corrupt();
  }

  const lengths = new Uint8Array(alphabetSize);
  let symbol = 0;
  let previousLength = 8;
  let tokens = 0;
  while (symbol < alphabetSize && tokens < maxSymbol) {
    const codeLength = readSymbol(codeLengthTree, br);
    tokens++;
    if (codeLength < 16) {
      lengths[symbol++] = codeLength;
      if (codeLength !== 0) previousLength = codeLength;
    } else if (codeLength === 16) {
      const repeat = 3 + br.readBits(2);
      if (symbol + repeat > alphabetSize) corrupt();
      lengths.fill(previousLength, symbol, symbol + repeat);
      symbol += repeat;
    } else if (codeLength === 17) {
      const repeat = 3 + br.readBits(3);
      if (symbol + repeat > alphabetSize) corrupt();
      lengths.fill(0, symbol, symbol + repeat);
      symbol += repeat;
    } else {
      const repeat = 11 + br.readBits(7);
      if (symbol + repeat > alphabetSize) corrupt();
      lengths.fill(0, symbol, symbol + repeat);
      symbol += repeat;
    }
  }
  return buildHuffman(lengths, alphabetSize);
}

interface HuffmanGroup {
  green: Huffman;
  red: Huffman;
  blue: Huffman;
  alpha: Huffman;
  distance: Huffman;
}

function readHuffmanGroup(br: BitReader, cacheBits: number): HuffmanGroup {
  const cacheSize = cacheBits > 0 ? 1 << cacheBits : 0;
  return {
    green: readHuffmanCode(br, 256 + 24 + cacheSize),
    red: readHuffmanCode(br, 256),
    blue: readHuffmanCode(br, 256),
    alpha: readHuffmanCode(br, 256),
    distance: readHuffmanCode(br, 40),
  };
}

function readColorCacheBits(br: BitReader): number {
  if (!br.readBit()) return 0;
  const bits = br.readBits(4);
  if (bits < 1 || bits > MAX_CACHE_BITS) corrupt();
  return bits;
}

function prefixValue(prefixCode: number, br: BitReader): number {
  if (prefixCode < 4) return prefixCode + 1;
  const extraBits = (prefixCode - 2) >> 1;
  if (extraBits > 24) corrupt();
  const offset = (2 + (prefixCode & 1)) << extraBits;
  return offset + br.readBits(extraBits) + 1;
}

interface EntropyMap {
  bits: number;
  width: number;
  pixels: Uint32Array;
}

function decodeImageData(
  br: BitReader,
  width: number,
  height: number,
  groups: readonly HuffmanGroup[],
  entropy: EntropyMap | null,
  cacheBits: number,
): Uint32Array {
  const total = width * height;
  if (!Number.isSafeInteger(total) || total <= 0 || total > MAX_PIXELS) corrupt();
  const pixels = new Uint32Array(total);
  const cacheSize = cacheBits > 0 ? 1 << cacheBits : 0;
  const cache = cacheSize > 0 ? new Uint32Array(cacheSize) : null;
  const cacheShift = 32 - cacheBits;
  const insertCache = (color: number): void => {
    if (!cache) return;
    cache[Math.imul(0x1e35a7bd, color) >>> cacheShift] = color;
  };

  let pos = 0;
  while (pos < total) {
    let group = groups[0]!;
    if (entropy) {
      const x = pos % width;
      const y = Math.floor(pos / width);
      const metaIndex = (y >> entropy.bits) * entropy.width + (x >> entropy.bits);
      const metaCode = (entropy.pixels[metaIndex]! >>> 8) & 0xffff;
      const mapped = groups[metaCode];
      if (!mapped) corrupt();
      group = mapped;
    }
    const green = readSymbol(group.green, br);
    if (green < 256) {
      const red = readSymbol(group.red, br);
      const blue = readSymbol(group.blue, br);
      const alpha = readSymbol(group.alpha, br);
      if (red > 255 || blue > 255 || alpha > 255) corrupt();
      const pixel = (((alpha << 24) | (red << 16) | (green << 8) | blue) >>> 0);
      pixels[pos++] = pixel;
      insertCache(pixel);
    } else if (green < 256 + 24) {
      const length = prefixValue(green - 256, br);
      const distanceSymbol = readSymbol(group.distance, br);
      const distanceCode = prefixValue(distanceSymbol, br);
      let distance: number;
      if (distanceCode > 120) {
        distance = distanceCode - 120;
      } else {
        const planeCode = CODE_TO_PLANE[distanceCode - 1]!;
        const yOffset = planeCode >> 4;
        const xOffset = 8 - (planeCode & 0xf);
        distance = yOffset * width + xOffset;
        if (distance < 1) distance = 1;
      }
      if (distance < 1 || distance > pos || length < 1 || length > total - pos) corrupt();
      for (let i = 0; i < length; i++) {
        const pixel = pixels[pos - distance]!;
        pixels[pos++] = pixel;
        insertCache(pixel);
      }
    } else {
      if (!cache) corrupt();
      const cacheIndex = green - (256 + 24);
      if (cacheIndex >= cacheSize) corrupt();
      const pixel = cache[cacheIndex]!;
      pixels[pos++] = pixel;
      insertCache(pixel);
    }
  }
  return pixels;
}

interface PredictorTransform {
  type: 0;
  bits: number;
  data: Uint32Array;
}

interface ColorTransform {
  type: 1;
  bits: number;
  data: Uint32Array;
}

interface SubtractGreenTransform {
  type: 2;
}

interface ColorIndexingTransform {
  type: 3;
  bits: number;
  /** 缩减前的图像宽度。 */
  expandedWidth: number;
  data: Uint32Array;
}

type Transform = PredictorTransform | ColorTransform | SubtractGreenTransform | ColorIndexingTransform;

const divRoundUp = (value: number, divisor: number): number => Math.floor((value + divisor - 1) / divisor);

function expandPalette(raw: Uint32Array, numColors: number, bits: number): Uint32Array {
  const finalColors = 1 << (8 >> bits);
  const palette = new Uint32Array(finalColors);
  palette[0] = raw[0]!;
  for (let i = 1; i < numColors; i++) {
    const delta = raw[i]!;
    const previous = palette[i - 1]!;
    const alpha = (((previous >>> 24) & 0xff) + ((delta >>> 24) & 0xff)) & 0xff;
    const red = (((previous >>> 16) & 0xff) + ((delta >>> 16) & 0xff)) & 0xff;
    const green = (((previous >>> 8) & 0xff) + ((delta >>> 8) & 0xff)) & 0xff;
    const blue = ((previous & 0xff) + (delta & 0xff)) & 0xff;
    palette[i] = (((alpha << 24) | (red << 16) | (green << 8) | blue) >>> 0);
  }
  return palette;
}

function decodeImageStream(br: BitReader, width: number, height: number, level0: boolean): Uint32Array {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || width * height > MAX_PIXELS) {
    corrupt();
  }
  let xsize = width;
  const ysize = height;
  const transforms: Transform[] = [];
  if (level0) {
    let seen = 0;
    while (br.readBit()) {
      const type = br.readBits(2);
      if (seen & (1 << type)) corrupt();
      seen |= 1 << type;
      if (type === 0 || type === 1) {
        const bits = br.readBits(3) + 2;
        const transformWidth = divRoundUp(xsize, 1 << bits);
        const transformHeight = divRoundUp(ysize, 1 << bits);
        const data = decodeImageStream(br, transformWidth, transformHeight, false);
        transforms.push(type === 0 ? { type: 0, bits, data } : { type: 1, bits, data });
      } else if (type === 2) {
        transforms.push({ type: 2 });
      } else {
        const numColors = br.readBits(8) + 1;
        const bits = numColors > 16 ? 0 : numColors > 4 ? 1 : numColors > 2 ? 2 : 3;
        const raw = decodeImageStream(br, numColors, 1, false);
        const data = expandPalette(raw, numColors, bits);
        transforms.push({ type: 3, bits, expandedWidth: xsize, data });
        xsize = divRoundUp(xsize, 1 << bits);
      }
    }
  }

  const cacheBits = readColorCacheBits(br);
  let entropy: EntropyMap | null = null;
  if (level0 && br.readBit()) {
    const bits = br.readBits(3) + 2;
    const mapWidth = divRoundUp(xsize, 1 << bits);
    const mapHeight = divRoundUp(ysize, 1 << bits);
    const pixels = decodeImageStream(br, mapWidth, mapHeight, false);
    let maxGroup = 0;
    for (let i = 0; i < pixels.length; i++) {
      const group = (pixels[i]! >>> 8) & 0xffff;
      if (group > maxGroup) maxGroup = group;
    }
    entropy = { bits, width: mapWidth, pixels };
    const groups: HuffmanGroup[] = [];
    for (let i = 0; i <= maxGroup; i++) groups.push(readHuffmanGroup(br, cacheBits));
    let pixelsOut = decodeImageData(br, xsize, ysize, groups, entropy, cacheBits);
    pixelsOut = applyInverseTransforms(pixelsOut, xsize, width, height, transforms);
    return pixelsOut;
  }

  const groups: HuffmanGroup[] = [readHuffmanGroup(br, cacheBits)];
  const pixels = decodeImageData(br, xsize, ysize, groups, entropy, cacheBits);
  return applyInverseTransforms(pixels, xsize, width, height, transforms);
}

const channel = (pixel: number, shift: number): number => (pixel >>> shift) & 0xff;
const pack = (alpha: number, red: number, green: number, blue: number): number =>
  (((alpha & 0xff) << 24) | ((red & 0xff) << 16) | ((green & 0xff) << 8) | (blue & 0xff)) >>> 0;

function inverseSubtractGreen(pixels: Uint32Array): void {
  for (let i = 0; i < pixels.length; i++) {
    const pixel = pixels[i]!;
    const green = channel(pixel, 8);
    pixels[i] = pack(channel(pixel, 24), channel(pixel, 16) + green, green, channel(pixel, 0) + green);
  }
}

function inverseColorTransform(pixels: Uint32Array, width: number, bits: number, table: Uint32Array): void {
  const height = pixels.length / width;
  if (!Number.isInteger(height)) corrupt();
  const tableWidth = divRoundUp(width, 1 << bits);
  const tableHeight = divRoundUp(height, 1 << bits);
  if (table.length !== tableWidth * tableHeight) corrupt();
  const delta = (transform: number, color: number): number =>
    (((transform << 24) >> 24) * ((color << 24) >> 24)) >> 5;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pos = y * width + x;
      const pixel = pixels[pos]!;
      const green = channel(pixel, 8);
      const red = channel(pixel, 16);
      const blue = channel(pixel, 0);
      const element = table[(y >> bits) * tableWidth + (x >> bits)]!;
      const newRed = red + delta(channel(element, 0), green);
      let newBlue = blue + delta(channel(element, 8), green);
      newBlue += delta(channel(element, 16), newRed & 0xff);
      pixels[pos] = pack(channel(pixel, 24), newRed & 0xff, green, newBlue & 0xff);
    }
  }
}

function average2(a: number, b: number): number {
  return pack(
    (channel(a, 24) + channel(b, 24)) >> 1,
    (channel(a, 16) + channel(b, 16)) >> 1,
    (channel(a, 8) + channel(b, 8)) >> 1,
    (channel(a, 0) + channel(b, 0)) >> 1,
  );
}

function selectPredictor(left: number, top: number, topLeft: number): number {
  const channels = [24, 16, 8, 0] as const;
  let leftScore = 0;
  let topScore = 0;
  for (const shift of channels) {
    const l = channel(left, shift);
    const t = channel(top, shift);
    const tl = channel(topLeft, shift);
    const estimated = l + t - tl;
    leftScore += Math.abs(estimated - l);
    topScore += Math.abs(estimated - t);
  }
  return leftScore < topScore ? left : top;
}

function clampAddSubtractFull(left: number, top: number, topLeft: number): number {
  const clamp = (value: number): number => (value < 0 ? 0 : value > 255 ? 255 : value);
  return pack(
    clamp(channel(left, 24) + channel(top, 24) - channel(topLeft, 24)),
    clamp(channel(left, 16) + channel(top, 16) - channel(topLeft, 16)),
    clamp(channel(left, 8) + channel(top, 8) - channel(topLeft, 8)),
    clamp(channel(left, 0) + channel(top, 0) - channel(topLeft, 0)),
  );
}

function clampAddSubtractHalf(average: number, topLeft: number): number {
  const clamp = (value: number): number => (value < 0 ? 0 : value > 255 ? 255 : value);
  const half = (shift: number): number => {
    const a = channel(average, shift);
    return clamp(a + Math.trunc((a - channel(topLeft, shift)) / 2));
  };
  return pack(half(24), half(16), half(8), half(0));
}

function predict(mode: number, left: number, top: number, topLeft: number, topRight: number): number {
  switch (mode) {
    case 0: return 0xff000000;
    case 1: return left;
    case 2: return top;
    case 3: return topRight;
    case 4: return topLeft;
    case 5: return average2(average2(left, topRight), top);
    case 6: return average2(left, topLeft);
    case 7: return average2(left, top);
    case 8: return average2(topLeft, top);
    case 9: return average2(top, topRight);
    case 10: return average2(average2(left, topLeft), average2(top, topRight));
    case 11: return selectPredictor(left, top, topLeft);
    case 12: return clampAddSubtractFull(left, top, topLeft);
    case 13: return clampAddSubtractHalf(average2(left, top), topLeft);
    default: return corrupt();
  }
}

function addPixels(residual: number, predicted: number): number {
  return pack(
    channel(residual, 24) + channel(predicted, 24),
    channel(residual, 16) + channel(predicted, 16),
    channel(residual, 8) + channel(predicted, 8),
    channel(residual, 0) + channel(predicted, 0),
  );
}

function inversePredictor(pixels: Uint32Array, width: number, bits: number, modes: Uint32Array): void {
  const height = pixels.length / width;
  if (!Number.isInteger(height)) corrupt();
  const modeWidth = divRoundUp(width, 1 << bits);
  const modeHeight = divRoundUp(height, 1 << bits);
  if (modes.length !== modeWidth * modeHeight) corrupt();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pos = y * width + x;
      const residual = pixels[pos]!;
      let predicted: number;
      if (x === 0 && y === 0) {
        predicted = 0xff000000;
      } else if (y === 0) {
        predicted = pixels[pos - 1]!;
      } else if (x === 0) {
        predicted = pixels[pos - width]!;
      } else {
        const mode = channel(modes[(y >> bits) * modeWidth + (x >> bits)]!, 8);
        const left = pixels[pos - 1]!;
        const top = pixels[pos - width]!;
        const topLeft = pixels[pos - width - 1]!;
        const topRight = x === width - 1 ? pixels[y * width]! : pixels[pos - width + 1]!;
        predicted = predict(mode, left, top, topLeft, topRight);
      }
      pixels[pos] = addPixels(residual, predicted);
    }
  }
}

function inverseColorIndexing(pixels: Uint32Array, width: number, bits: number, palette: Uint32Array, expandedWidth: number): Uint32Array {
  const height = pixels.length / width;
  if (!Number.isInteger(height)) corrupt();
  const pixelsPerBundle = 1 << bits;
  const bitsPerIndex = 8 >> bits;
  const indexMask = (1 << bitsPerIndex) - 1;
  const output = new Uint32Array(expandedWidth * height);
  for (let y = 0; y < height; y++) {
    for (let bundle = 0; bundle < width; bundle++) {
      const packedGreen = channel(pixels[y * width + bundle]!, 8);
      for (let i = 0; i < pixelsPerBundle; i++) {
        const x = bundle * pixelsPerBundle + i;
        if (x >= expandedWidth) break;
        const index = (packedGreen >>> (i * bitsPerIndex)) & indexMask;
        output[y * expandedWidth + x] = index < palette.length ? palette[index]! : 0;
      }
    }
  }
  return output;
}

function applyInverseTransforms(pixels: Uint32Array, encodedWidth: number, width: number, height: number, transforms: readonly Transform[]): Uint32Array {
  let current = pixels;
  let currentWidth = encodedWidth;
  for (let i = transforms.length - 1; i >= 0; i--) {
    const transform = transforms[i]!;
    if (transform.type === 2) {
      inverseSubtractGreen(current);
    } else if (transform.type === 1) {
      inverseColorTransform(current, currentWidth, transform.bits, transform.data);
    } else if (transform.type === 0) {
      inversePredictor(current, currentWidth, transform.bits, transform.data);
    } else {
      const expandedWidth = transform.expandedWidth;
      if (expandedWidth <= 0) corrupt();
      current = inverseColorIndexing(current, currentWidth, transform.bits, transform.data, expandedWidth);
      currentWidth = expandedWidth;
    }
  }
  if (currentWidth !== width || current.length !== width * height) corrupt();
  return current;
}

/** 解码完整 VP8L 位流（从 0x2f 签名开始，含宽度/高度头）为 ARGB 像素。 */
export function decodeVp8l(data: Uint8Array): DecodedVp8l {
  if (data.length < 5) corrupt();
  const br = new BitReader(data);
  if (br.readBits(8) !== 0x2f) corrupt();
  const width = br.readBits(14) + 1;
  const height = br.readBits(14) + 1;
  br.readBits(1); // alpha_is_used 只是编码提示，不参与像素判定。
  if (br.readBits(3) !== 0) corrupt();
  const pixels = decodeImageStream(br, width, height, true);
  return { width, height, argb: pixels };
}
