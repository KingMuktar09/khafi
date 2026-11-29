// Dependency-free QR Code encoder (byte mode, error correction level M,
// versions 1-10). No npm package, no third-party image URL: a payment QR
// must be generated from code alone, because an external QR-image service
// would receive the buyer's UPI ID, amount and order id.
//
// Algorithm: QR Code specification (ISO/IEC 18004) — Reed-Solomon error
// correction over GF(256), BCH format/version information, zigzag data
// placement, function patterns, mask evaluation by penalty score. This
// follows the structure of Nayuki's reference encoder (public-domain
// style, widely used as the canonical small implementation). Only byte
// mode is implemented: a UPI payment URL is UTF-8 text, and byte mode
// covers every character in it.
//
// Limits: versions 1-10 at level M hold at most 213 data codewords
// (about 210 bytes of text in byte mode). A UPI URL
// for this site is about 90 characters
// ("upi://pay?pa=kingmuktar@fam&pn=Ghayb%20Chronicles&am=99.47&tn=ord_…"),
// so version 6-7 is typical. encodeText throws RangeError when the text
// does not fit — the caller must show an error, never a half QR.
//
// Correctness notes (what to check when this is applied):
//   - Unit tests in tests/qr.test.ts check size, finder/timing/dark
//     modules, format-info consistency, determinism and capacity.
//   - The final proof is a phone scan of the rendered QR on the live
//     site (see INTEGRATION.md) — scan it before calling the Pay
//     screen done.

export type QrEcl = 'L' | 'M' | 'Q' | 'H';

const ECL_FORMAT_BITS: Record<QrEcl, number> = { L: 1, M: 0, Q: 3, H: 2 };
const ECL_ORDINAL: Record<QrEcl, number> = { L: 0, M: 1, Q: 2, H: 3 };

// Error-correction codewords per block, by level and version 1-40.
// Index 0 is a placeholder (-1); use versions 1-10 here.
const ECC_CODEWORDS_PER_BLOCK: number[][] = [
  // L
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  // M
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  // Q
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  // H
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];

// Number of error-correction blocks, by level and version 1-40.
const NUM_ERROR_CORRECTION_BLOCKS: number[][] = [
  // L
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  // M
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 34, 35, 37, 38, 40, 43, 45],
  // Q
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 9, 9, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 21, 28, 33, 34, 35, 36, 37, 38, 39, 40, 43, 45],
  // H
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 53, 56, 59, 62, 65, 68, 71, 74],
];

export const QR_MIN_VERSION = 1;
export const QR_MAX_VERSION = 10;
export const QR_DEFAULT_ECL: QrEcl = 'M';

const PENALTY_N1 = 3;
const PENALTY_N2 = 3;
const PENALTY_N3 = 40;
const PENALTY_N4 = 10;

function getBit(x: number, i: number): boolean {
  return ((x >>> i) & 1) !== 0;
}

function getNumRawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function getNumDataCodewords(version: number, ecl: QrEcl): number {
  const o = ECL_ORDINAL[ecl];
  return (
    Math.floor(getNumRawDataModules(version) / 8) -
    ECC_CODEWORDS_PER_BLOCK[o][version] * NUM_ERROR_CORRECTION_BLOCKS[o][version]
  );
}

/** Character-count bits for byte mode: 8 for versions 1-9, 16 for 10+. */
function numCharCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

/** 15-bit format information for an error-correction level + mask. */
export function computeFormatBits(ecl: QrEcl, mask: number): number {
  const data = (ECL_FORMAT_BITS[ecl] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** 18-bit version information (only for versions 7 and up). */
function computeVersionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
  return (version << 12) | rem;
}

function getAlignmentPatternPositions(version: number): number[] {
  if (version === 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const step =
    version === 32
      ? 26
      : Math.ceil((version * 4 + numAlign * 2 + 1) / (numAlign * 2 - 2)) * 2;
  const result: number[] = [6];
  for (let i = numAlign - 1, pos = version * 4 + 10; i >= 1; i--, pos -= step) {
    result.splice(1, 0, pos);
  }
  return result;
}

// ---- Reed-Solomon over GF(256), primitive polynomial 0x11D ----

let gfExp: number[] | null = null;
let gfLog: number[] | null = null;

function gfTables(): { exp: number[]; log: number[] } {
  if (gfExp && gfLog) return { exp: gfExp, log: gfLog };
  const exp = new Array<number>(512);
  const log = new Array<number>(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    exp[i] = x;
    log[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
  gfExp = exp;
  gfLog = log;
  return { exp, log };
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  const { exp, log } = gfTables();
  return exp[log[a] + log[b]];
}

function reedSolomonComputeDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1; // Start with monomial x^0
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

function reedSolomonComputeRemainder(data: number[], divisor: number[]): number[] {
  const result = new Array<number>(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ (result.shift() as number);
    result.push(0);
    for (let i = 0; i < divisor.length; i++) {
      result[i] ^= gfMul(divisor[i], factor);
    }
  }
  return result;
}

// ---- Bit buffer ----

class BitBuffer {
  private bits: number[] = [];

  get length(): number {
    return this.bits.length;
  }

  appendBits(value: number, length: number): void {
    if (length < 0 || length > 31 || value >>> length !== 0) {
      throw new RangeError('Value out of range');
    }
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }

  appendBytes(data: number[]): void {
    for (const b of data) this.appendBits(b, 8);
  }

  toBytes(): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | (this.bits[i + j] || 0);
      out.push(byte);
    }
    return out;
  }
}

// ---- QR Code ----

export class QrCode {
  readonly version: number;
  readonly size: number;
  readonly ecl: QrEcl;
  readonly mask: number;
  readonly modules: boolean[][];

  private readonly isFunction: boolean[][];

  private constructor(version: number, ecl: QrEcl, dataCodewords: number[], mask: number) {
    if (version < QR_MIN_VERSION || version > QR_MAX_VERSION) {
      throw new RangeError('Version number out of range');
    }
    if (mask < -1 || mask > 7) throw new RangeError('Mask value out of range');
    this.version = version;
    this.ecl = ecl;
    this.size = version * 4 + 17;
    this.modules = [];
    this.isFunction = [];
    for (let y = 0; y < this.size; y++) {
      this.modules.push(new Array<boolean>(this.size).fill(false));
      this.isFunction.push(new Array<boolean>(this.size).fill(false));
    }

    this.drawFunctionPatterns();
    const allCodewords = this.addEccAndInterleave(dataCodewords);
    this.drawCodewords(allCodewords);

    if (mask === -1) {
      // Auto mask: try all 8, keep the lowest penalty score.
      let minPenalty = Infinity;
      let bestMask = 0;
      for (let i = 0; i < 8; i++) {
        this.applyMask(i);
        this.drawFormatBits(i);
        const penalty = this.getPenaltyScore();
        if (penalty < minPenalty) {
          bestMask = i;
          minPenalty = penalty;
        }
        this.applyMask(i); // Undo the mask so the next try starts clean.
      }
      mask = bestMask;
    }
    this.mask = mask;
    this.applyMask(mask);
    this.drawFormatBits(mask);
  }

  /** Encode UTF-8 text as a QR Code at level M, smallest version that fits. */
  static encodeText(text: string, ecl: QrEcl = QR_DEFAULT_ECL): QrCode {
    const bytes = new TextEncoder().encode(text);
    return QrCode.encodeBytes(Array.from(bytes), ecl);
  }

  /** Encode raw bytes (byte mode) as a QR Code at the given level. */
  static encodeBytes(data: number[], ecl: QrEcl = QR_DEFAULT_ECL): QrCode {
    const modeBits = 0x4; // Byte mode
    const bitLength = data.length * 8;

    // Smallest version that fits.
    let version = -1;
    for (let v = QR_MIN_VERSION; v <= QR_MAX_VERSION; v++) {
      const dataCapacityBits = getNumDataCodewords(v, ecl) * 8;
      const dataBits = 4 + numCharCountBits(v) + bitLength;
      if (dataBits <= dataCapacityBits) {
        version = v;
        break;
      }
    }
    if (version === -1) {
      throw new RangeError(
        `Text is too long for a version ${QR_MAX_VERSION} QR Code at level ${ecl} (${data.length} bytes).`
      );
    }

    const bb = new BitBuffer();
    bb.appendBits(modeBits, 4);
    bb.appendBits(data.length, numCharCountBits(version));
    bb.appendBytes(data);

    // Terminator + pad to a byte boundary, then pad bytes up to capacity.
    const dataCapacityBits = getNumDataCodewords(version, ecl) * 8;
    bb.appendBits(0, Math.min(4, dataCapacityBits - bb.length));
    bb.appendBits(0, (8 - (bb.length % 8)) % 8);
    for (let padByte = 0xec; bb.length < dataCapacityBits; padByte ^= 0xec ^ 0x11) {
      bb.appendBits(padByte, 8);
    }
    return new QrCode(version, ecl, bb.toBytes(), -1);
  }

  /** True when the module at (x, y) is dark. Out of range means light. */
  isDark(x: number, y: number): boolean {
    if (x < 0 || y < 0 || x >= this.size || y >= this.size) return false;
    return this.modules[y][x];
  }

  private setFunctionModule(x: number, y: number, isDark: boolean): void {
    this.modules[y][x] = isDark;
    this.isFunction[y][x] = true;
  }

  private addEccAndInterleave(data: number[]): number[] {
    const ver = this.version;
    const o = ECL_ORDINAL[this.ecl];
    const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[o][ver];
    const blockEccLen = ECC_CODEWORDS_PER_BLOCK[o][ver];
    const rawCodewords = Math.floor(getNumRawDataModules(ver) / 8);
    const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
    const shortBlockLen = Math.floor(rawCodewords / numBlocks);

    const blocks: number[][] = [];
    const rsDiv = reedSolomonComputeDivisor(blockEccLen);
    for (let i = 0, k = 0; i < numBlocks; i++) {
      const dat = data.slice(
        k,
        k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1)
      );
      k += dat.length;
      const ecc = reedSolomonComputeRemainder(dat, rsDiv);
      blocks.push([...dat, ...ecc]);
    }

    // Interleave bytes from every block (not concatenate). A short block
    // has no data byte at index shortBlockLen - blockEccLen, so skip it.
    const result: number[] = [];
    for (let i = 0; i < blocks[0].length; i++) {
      for (let j = 0; j < blocks.length; j++) {
        if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) {
          result.push(blocks[j][i]);
        }
      }
    }
    return result;
  }

  private drawFunctionPatterns(): void {
    const size = this.size;
    // Timing patterns.
    for (let i = 0; i < size; i++) {
      this.setFunctionModule(6, i, i % 2 === 0);
      this.setFunctionModule(i, 6, i % 2 === 0);
    }
    // Finder patterns (3 corners, with separators).
    for (const [cx, cy] of [
      [3, 3],
      [size - 4, 3],
      [3, size - 4],
    ]) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          const xx = cx + dx;
          const yy = cy + dy;
          if (0 <= xx && xx < size && 0 <= yy && yy < size) {
            this.setFunctionModule(xx, yy, dist !== 2 && dist !== 4);
          }
        }
      }
    }
    // Alignment patterns.
    const alignPos = getAlignmentPatternPositions(this.version);
    const numAlign = alignPos.length;
    for (let i = 0; i < numAlign; i++) {
      for (let j = 0; j < numAlign; j++) {
        // Skip the three finder corners.
        if (
          (i === 0 && j === 0) ||
          (i === 0 && j === numAlign - 1) ||
          (i === numAlign - 1 && j === 0)
        ) {
          continue;
        }
        const cx = alignPos[i];
        const cy = alignPos[j];
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            this.setFunctionModule(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
          }
        }
      }
    }
    // Format bits (drawn again after masking, with the chosen mask).
    this.drawFormatBits(0);
    // Version bits (versions 7 and up).
    if (this.version >= 7) {
      const bits = computeVersionBits(this.version);
      for (let i = 0; i < 18; i++) {
        const bit = getBit(bits, i);
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        this.setFunctionModule(a, b, bit);
        this.setFunctionModule(b, a, bit);
      }
    }
  }

  private drawFormatBits(mask: number): void {
    const bits = computeFormatBits(this.ecl, mask);
    const size = this.size;
    for (let i = 0; i <= 5; i++) this.setFunctionModule(8, i, getBit(bits, i));
    this.setFunctionModule(8, 7, getBit(bits, 6));
    this.setFunctionModule(8, 8, getBit(bits, 7));
    this.setFunctionModule(7, 8, getBit(bits, 8));
    for (let i = 9; i < 15; i++) this.setFunctionModule(14 - i, 8, getBit(bits, i));
    for (let i = 0; i < 8; i++) this.setFunctionModule(size - 1 - i, 8, getBit(bits, i));
    for (let i = 8; i < 15; i++) this.setFunctionModule(8, size - 15 + i, getBit(bits, i));
    this.setFunctionModule(size - 8, 8, true); // Always-dark module
  }

  private drawCodewords(data: number[]): void {
    const size = this.size;
    let i = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;
          if (!this.isFunction[y][x] && i < data.length * 8) {
            this.modules[y][x] = getBit(data[i >>> 3], 7 - (i & 7));
            i++;
          }
        }
      }
    }
    if (i !== data.length * 8) throw new Error('Codeword placement bug: not all bits placed');
  }

  private applyMask(mask: number): void {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        let invert = false;
        switch (mask) {
          case 0:
            invert = (x + y) % 2 === 0;
            break;
          case 1:
            invert = y % 2 === 0;
            break;
          case 2:
            invert = x % 3 === 0;
            break;
          case 3:
            invert = (x + y) % 3 === 0;
            break;
          case 4:
            invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
            break;
          case 5:
            invert = ((x * y) % 2) + ((x * y) % 3) === 0;
            break;
          case 6:
            invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
            break;
          case 7:
            invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
            break;
          default:
            throw new RangeError('Mask value out of range');
        }
        if (!this.isFunction[y][x] && invert) this.modules[y][x] = !this.modules[y][x];
      }
    }
  }

  private getPenaltyScore(): number {
    let result = 0;
    const size = this.size;
    // Rule 1: runs of 5+ same-colour modules in a row or column.
    for (let y = 0; y < size; y++) {
      let runColor = false;
      let runLength = 0;
      for (let x = 0; x < size; x++) {
        if (this.modules[y][x] === runColor) {
          runLength++;
        } else {
          if (runLength >= 5) result += PENALTY_N1 + (runLength - 5);
          runColor = this.modules[y][x];
          runLength = 1;
        }
      }
      if (runLength >= 5) result += PENALTY_N1 + (runLength - 5);
    }
    for (let x = 0; x < size; x++) {
      let runColor = false;
      let runLength = 0;
      for (let y = 0; y < size; y++) {
        if (this.modules[y][x] === runColor) {
          runLength++;
        } else {
          if (runLength >= 5) result += PENALTY_N1 + (runLength - 5);
          runColor = this.modules[y][x];
          runLength = 1;
        }
      }
      if (runLength >= 5) result += PENALTY_N1 + (runLength - 5);
    }
    // Rule 2: 2x2 blocks of the same colour.
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const color = this.modules[y][x];
        if (
          color === this.modules[y][x + 1] &&
          color === this.modules[y + 1][x] &&
          color === this.modules[y + 1][x + 1]
        ) {
          result += PENALTY_N2;
        }
      }
    }
    // Rule 3: finder-like pattern 1011101 with 4 light modules before/after.
    const finderLike = [true, false, true, true, true, false, true];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x <= size - 11; x++) {
        if (this.matchesPatternRow(y, x, finderLike, false)) result += PENALTY_N3;
        if (this.matchesPatternRow(y, x, finderLike, true)) result += PENALTY_N3;
      }
    }
    for (let x = 0; x < size; x++) {
      for (let y = 0; y <= size - 11; y++) {
        if (this.matchesPatternCol(x, y, finderLike, false)) result += PENALTY_N3;
        if (this.matchesPatternCol(x, y, finderLike, true)) result += PENALTY_N3;
      }
    }
    // Rule 4: proportion of dark modules far from half.
    let dark = 0;
    for (const row of this.modules) for (const color of row) if (color) dark++;
    const total = size * size;
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    result += k * PENALTY_N4;
    return result;
  }

  // Module at (x, y); outside the symbol counts as light, as in the
  // reference encoder (out-of-bounds modules are light).
  private moduleAt(x: number, y: number): boolean {
    if (y < 0 || y >= this.modules.length) return false;
    const row = this.modules[y];
    if (!row || x < 0 || x >= row.length) return false;
    return row[x];
  }

  private matchesPatternRow(y: number, x: number, pattern: boolean[], reversed: boolean): boolean {
    // Pattern is 7 modules; check 4 light modules before (or after when reversed).
    const p = reversed ? [...pattern].reverse() : pattern;
    for (let i = 0; i < 7; i++) {
      if (this.modules[y][x + i] !== p[i]) return false;
    }
    if (reversed) {
      // 0000 before the pattern.
      for (let i = 0; i < 4; i++) if (this.moduleAt(x - 1 - i, y)) return false;
    } else {
      // 0000 after the pattern.
      for (let i = 0; i < 4; i++) if (this.moduleAt(x + 7 + i, y)) return false;
    }
    return true;
  }

  private matchesPatternCol(x: number, y: number, pattern: boolean[], reversed: boolean): boolean {
    const p = reversed ? [...pattern].reverse() : pattern;
    for (let i = 0; i < 7; i++) {
      if (this.modules[y + i][x] !== p[i]) return false;
    }
    if (reversed) {
      for (let i = 0; i < 4; i++) if (this.moduleAt(x, y - 1 - i)) return false;
    } else {
      for (let i = 0; i < 4; i++) if (this.moduleAt(x, y + 7 + i)) return false;
    }
    return true;
  }
}
