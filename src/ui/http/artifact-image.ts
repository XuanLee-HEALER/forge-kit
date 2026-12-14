import { extname } from "node:path";

type ReadBytes = (offset: number, length: number) => Buffer;
type ImageFormat = {
  mime: string;
  headerBytes: number;
  matches: (header: Buffer, size: number, read: ReadBytes) => boolean;
};

function hasBytes(header: Buffer, signature: string, offset = 0): boolean {
  return header.toString("latin1", offset, offset + signature.length) === signature;
}

function avifBrand(bytes: Buffer, offset: number): boolean {
  const brand = bytes.toString("latin1", offset, offset + 4);
  return brand === "avif" || brand === "avis";
}

/** Check the first ISO BMFF box and scan only its declared compatible brands. */
function avifSignature(header: Buffer, size: number, read: ReadBytes): boolean {
  if (header.length < 16 || !hasBytes(header, "ftyp", 4)) return false;
  const declared = header.readUInt32BE(0);
  const brandOffset = declared === 1 ? 16 : 8;
  if (header.length < brandOffset + 8) return false;
  const end = declared === 1 ? header.readBigUInt64BE(8) : BigInt(declared || size);
  const compatibleOffset = brandOffset + 8;
  if (end < BigInt(compatibleOffset) || end > BigInt(size) || end % 4n !== 0n) return false;
  if (avifBrand(header, brandOffset)) return true;
  for (let offset = compatibleOffset; offset < Number(end); ) {
    const brands = read(offset, Math.min(4096, Number(end) - offset));
    for (let index = 0; index < brands.length; index += 4) {
      if (avifBrand(brands, index)) return true;
    }
    offset += brands.length;
  }
  return false;
}

const jpeg: ImageFormat = {
  mime: "image/jpeg",
  headerBytes: 3,
  matches: (header) => hasBytes(header, "\xff\xd8\xff"),
};
const formats: ReadonlyMap<string, ImageFormat> = new Map([
  [".png", { mime: "image/png", headerBytes: 8, matches: (header) => hasBytes(header, "\x89PNG\r\n\x1a\n") }],
  [".jpg", jpeg],
  [".jpeg", jpeg],
  [
    ".webp",
    {
      mime: "image/webp",
      headerBytes: 12,
      matches: (header) => hasBytes(header, "RIFF") && hasBytes(header, "WEBP", 8),
    },
  ],
  [
    ".gif",
    {
      mime: "image/gif",
      headerBytes: 6,
      matches: (header) => hasBytes(header, "GIF87a") || hasBytes(header, "GIF89a"),
    },
  ],
  [".avif", { mime: "image/avif", headerBytes: 24, matches: avifSignature }],
  [".bmp", { mime: "image/bmp", headerBytes: 2, matches: (header) => hasBytes(header, "BM") }],
  [
    ".ico",
    {
      mime: "image/x-icon",
      headerBytes: 6,
      matches: (header) => header.length >= 6 && hasBytes(header, "\0\0\x01\0") && header.readUInt16LE(4) > 0,
    },
  ],
]);

/** Select the fixed MIME mapping by case-insensitive filename extension. */
export function artifactImageFormat(path: string): ImageFormat | undefined {
  return formats.get(extname(path).toLowerCase());
}

/** Validate the format using bounded reads that must return exactly the requested bytes. */
export function matchesImage(format: ImageFormat, size: number, read: ReadBytes): boolean {
  return format.matches(read(0, Math.min(size, format.headerBytes)), size, read);
}
