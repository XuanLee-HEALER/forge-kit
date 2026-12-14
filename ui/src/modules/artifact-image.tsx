import { useContext, useLayoutEffect, useState } from "preact/hooks";
import { SnapshotContext } from "../client";
import { ResourceFailure } from "../components";
import type { ArtifactImage } from "../contracts";

const imageLimit = 10 * 1024 * 1024;
const imageFormats = new Map([
  ["image/png", "PNG"],
  ["image/jpeg", "JPEG"],
  ["image/webp", "WebP"],
  ["image/gif", "GIF"],
  ["image/avif", "AVIF"],
  ["image/bmp", "BMP"],
  ["image/x-icon", "ICO"],
]);

const imageRequestError = "无法读取图片，请检查连接后重试。";
const imageDecodeError = "无法解码图片，文件可能已损坏。";

class ImagePreviewError extends Error {}

interface DecodedImage {
  metadata: ArtifactImage;
  source: string;
  width: number;
  height: number;
}

/** Read at most the authorized byte count and reject changed or unrecognized content. */
async function readImageBytes(response: Response, metadata: ArtifactImage) {
  const { mime_type: mime, size_bytes: length } = metadata;
  if (!imageFormats.has(mime) || response.headers.get("Content-Type") !== mime) {
    throw new ImagePreviewError("图片格式不受支持，或与文件信息不一致。");
  }
  if (length > imageLimit) throw new ImagePreviewError("图片超过 10 MiB 的预览大小上限。");
  if (!Number.isSafeInteger(length) || length <= 0 || !response.body) {
    throw new ImagePreviewError("无法读取完整图片，文件大小无效。");
  }
  const bytes = new Uint8Array(length);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (offset + chunk.value.length > length) {
        throw new ImagePreviewError("图片大小已变化，请重试。");
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== length) throw new ImagePreviewError("图片大小已变化，请重试。");
  return bytes;
}

async function imageDataUrl(blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  const reader = new FileReader();
  const abort = () => reader.abort();
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.onabort = () => reject(signal.reason);
      reader.readAsDataURL(blob);
    });
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function decodeImage(source: string, metadata: ArtifactImage, signal: AbortSignal) {
  signal.throwIfAborted();
  const image = new Image();
  const abort = () => image.removeAttribute("src");
  signal.addEventListener("abort", abort, { once: true });
  try {
    image.src = source;
    await image.decode();
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) throw new Error(imageDecodeError);
    return { metadata, source, width: image.naturalWidth, height: image.naturalHeight };
  } catch {
    throw new ImagePreviewError(imageDecodeError);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Keep decoded pixels local to the selection and replace them together with their file metadata. */
export function ArtifactImagePreview({
  mediaPath,
  metadataPath,
  metadata,
  metadataFailed,
  retry,
}: {
  mediaPath: string;
  metadataPath: string;
  metadata: ArtifactImage;
  metadataFailed: boolean;
  retry: () => void;
}) {
  const client = useContext(SnapshotContext);
  const [decoded, setDecoded] = useState<DecodedImage>();
  const [error, setError] = useState<{ metadata: ArtifactImage; message: string }>();

  useLayoutEffect(() => {
    if (metadataFailed || !client) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { version } = client.bindingState;
    const current = () => {
      const resource = client.get(metadataPath);
      const binding = client.bindingState;
      return (
        !signal.aborted &&
        binding.valid &&
        binding.version === version &&
        resource.state === "ready" &&
        !resource.updateError &&
        resource.value === metadata
      );
    };
    const report = (message: string) => {
      if (current()) setError({ message, metadata });
    };
    setError(undefined);
    void (async () => {
      const media = await client.readMedia(mediaPath, metadataPath, signal);
      if (!current()) {
        if (media.state === "ready") void media.value.body?.cancel().catch(() => undefined);
        return;
      }
      if (media.state === "failed") {
        report(media.error.message);
        return;
      }
      if (media.state !== "ready") return;
      try {
        const bytes = await readImageBytes(media.value, metadata);
        if (!current()) return;
        const source = await imageDataUrl(new Blob([bytes], { type: metadata.mime_type }), signal);
        if (!current()) return;
        const next = await decodeImage(source, metadata, signal);
        if (current()) setDecoded(next);
      } catch (failure) {
        void media.value.body?.cancel().catch(() => undefined);
        report(failure instanceof ImagePreviewError ? failure.message : imageRequestError);
      }
    })();
    return () => controller.abort();
  }, [client, mediaPath, metadataPath, metadata, metadataFailed]);

  const shown = decoded?.metadata ?? metadata;
  const failure = !metadataFailed && error?.metadata === metadata ? error.message : undefined;
  return (
    <>
      <div class="file-preview-header">
        <p class="file-path mono">{shown.path}</p>
        <div class="file-image-meta">
          <span>{imageFormats.get(shown.mime_type) ?? shown.mime_type}</span>
          <span>{shown.size_bytes.toLocaleString("zh-CN")} 字节</span>
          {decoded && (
            <span>
              {decoded.width} × {decoded.height} 像素
            </span>
          )}
        </div>
      </div>
      {decoded && (
        <div class="file-image-canvas">
          <img src={decoded.source} alt={shown.path} />
        </div>
      )}
      {failure && <ResourceFailure message={failure} retry={retry} />}
      {!decoded && !failure && !metadataFailed && (
        <div class="loading-note" role="status">
          正在读取图片…
        </div>
      )}
    </>
  );
}
