import { useEffect, useRef, useState, type ReactNode, type ClipboardEvent } from "react";
import { ImageSquare } from "@phosphor-icons/react";
import { bridge, type TaskImageDto } from "../bridge";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/bmp", "image/webp"]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export async function prepareImage(file: File) {
  if (!IMAGE_TYPES.has(file.type))
    throw new Error("支持 PNG、JPEG、GIF、BMP 和 WebP 图片。");
  if (file.size === 0 || file.size > MAX_IMAGE_BYTES)
    throw new Error(`图片“${file.name}”为空或超过 10 MB。`);

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error(`无法读取图片“${file.name}”。`));
    reader.readAsDataURL(file);
  });
  const image = new Image();
  image.src = dataUrl;
  try { await image.decode(); }
  catch { throw new Error(`无法解码图片“${file.name}”，请检查文件是否损坏。`); }
  if (image.naturalWidth * image.naturalHeight > 40_000_000)
    throw new Error("图片分辨率超过 4000 万像素，请缩小后再添加。");

  const scale = Math.min(1, 240 / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  return {
    fileName: file.name || `截图-${Date.now()}.png`,
    contentType: file.type,
    data: dataUrl.slice(dataUrl.indexOf(",") + 1),
    thumbnail: canvas.toDataURL("image/png").split(",")[1],
  };
}

export function TaskImages({ taskId, children }: { taskId: number; children: ReactNode }) {
  const [images, setImages] = useState<TaskImageDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [previewId, setPreviewId] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const mounted = useRef(false);
  const loadRevision = useRef(0);

  async function refresh() {
    const revision = ++loadRevision.current;
    try {
      const result = await bridge.request<TaskImageDto[]>("tasks.images.list", { taskId });
      if (mounted.current && revision === loadRevision.current) setImages(result);
    } catch (reason) {
      if (mounted.current && revision === loadRevision.current) setError((reason as Error).message);
    } finally {
      if (mounted.current && revision === loadRevision.current) setLoading(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const unsubscribe = bridge.subscribe("tasks.images.changed", (payload) => {
      if ((payload as { taskId: number }).taskId === taskId) void refresh();
    });
    return () => { mounted.current = false; unsubscribe(); };
  }, [taskId]);

  async function addImages(files: File[]) {
    if (busyRef.current) {
      setError("正在处理图片，请完成后再添加。");
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      for (const file of files) {
        const image = await prepareImage(file);
        await bridge.request("tasks.images.add", { taskId, ...image });
        await refresh();
      }
    } catch (reason) {
      if (mounted.current) setError((reason as Error).message);
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function pasteImages(event: ClipboardEvent<HTMLDivElement>) {
    const files = clipboardImages(event);
    if (files.length === 0) return;
    event.preventDefault();
    void addImages(files);
  }

  async function deleteImage(image: TaskImageDto) {
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await bridge.request("tasks.images.delete", { taskId, imageId: image.id });
      await refresh();
    } catch (reason) {
      if (mounted.current) setError((reason as Error).message);
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <div onPaste={pasteImages}>
      {children}
      <section className="content-section task-images-section" aria-label="图片附件" tabIndex={0}>
        <div className="section-title-row">
          <h3>图片附件</h3>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => fileInput.current!.click()}>
            {busy ? "正在处理…" : "添加图片"}
          </button>
          <input ref={fileInput} type="file" hidden multiple accept="image/png,image/jpeg,image/gif,image/bmp,image/webp"
            onChange={(event) => {
              const files = Array.from(event.target.files!);
              event.target.value = "";
              if (files.length > 0) void addImages(files);
            }} />
        </div>
        <p className="task-images-help">选择图片，或在任务内容和此区域按 Ctrl+V 粘贴截图。每张最多 10 MB。</p>
        {error && <div className="task-images-error" role="alert">{error} <button type="button" className="secondary-button" disabled={busy} onClick={() => { setError(""); void refresh(); }}>重新加载</button></div>}
        {loading && <p role="status">正在加载图片…</p>}
        {!loading && !images.length && !error && <p className="task-images-help">暂无图片附件</p>}
        <div className="task-images-grid">
          {images.map((image) => (
            <article className="task-image-card" key={image.id}>
              <button type="button" className="task-image-thumbnail" disabled={busy} aria-label={`查看大图：${image.fileName}`} onClick={() => setPreviewId(image.id)}>
                <img src={image.thumbnailUrl} alt={image.fileName} />
              </button>
              <span title={image.fileName}>{image.fileName}</span>
              <button type="button" className="secondary-button" disabled={busy} aria-label={`删除图片：${image.fileName}`} onClick={() => void deleteImage(image)}>删除</button>
            </article>
          ))}
        </div>
      </section>
      {previewId !== null && <TaskImageViewer taskId={taskId} initialImageId={previewId} onClose={() => setPreviewId(null)} />}

    </div>
  );
}

export type PreparedTaskImage = Awaited<ReturnType<typeof prepareImage>>;

export function clipboardImages(event: ClipboardEvent): File[] {
  const files: File[] = [];
  for (const item of Array.from(event.clipboardData.items)) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (file) {
        const extension = file.type.split("/")[1].replace("jpeg", "jpg");
        files.push(new File([file], `截图-${Date.now()}.${extension}`, { type: file.type }));
      }
    }
  }
  return files;
}

export function DraftImages({ images, disabled, onRemove }: {
  images: PreparedTaskImage[]; disabled: boolean; onRemove(index: number): void;
}) {
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  return <div className="task-images-grid">
    {images.map((image, index) => <article className="task-image-card" key={index}>
      <button type="button" className="task-image-thumbnail task-draft-thumbnail" disabled={disabled}
        aria-label={`查看大图：${image.fileName}`} onClick={() => setPreviewIndex(index)}>
        <img src={`data:image/png;base64,${image.thumbnail}`} alt={image.fileName} />
      </button>
      <button type="button" className="secondary-button" disabled={disabled} onClick={() => onRemove(index)} aria-label={`移除待保存图片：${image.fileName}`}>移除</button>
    </article>)}
    {previewIndex !== null && <TaskImageViewer draft={{ images, index: previewIndex }} onClose={() => setPreviewIndex(null)} />}
  </div>;
}

export function TaskImageButton({ taskId }: { taskId: number }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="task-image-indicator" data-task-reorder-ignore
      title="查看任务附图" aria-label="查看任务附图" onClick={(event) => { event.stopPropagation(); setOpen(true); }}>
      <ImageSquare size={17} />
    </button>
    {open && <TaskImageViewer taskId={taskId} onClose={() => setOpen(false)} />}
  </>;
}

type ImageViewerProps = { onClose(): void } & (
  | { taskId: number; initialImageId?: number; draft?: never }
  | { draft: { images: PreparedTaskImage[]; index: number }; taskId?: never; initialImageId?: never }
);

function TaskImageViewer({ taskId, initialImageId, draft, onClose }: ImageViewerProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [savedImages, setSavedImages] = useState<TaskImageDto[]>([]);
  const images = draft?.images ?? savedImages;
  const [index, setIndex] = useState(draft?.index ?? 0);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(!draft);
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");
  const copyingRef = useRef(false);
  useEffect(() => {
    dialog.current!.showModal();
    if (taskId === undefined) return;
    let active = true;
    bridge.request<TaskImageDto[]>("tasks.images.list", { taskId }).then((result) => {
      if (!active) return;
      setSavedImages(result);
      setIndex(Math.max(0, result.findIndex((image) => image.id === initialImageId)));
      setLoading(false);
    }).catch((reason: Error) => {
      if (active) {
        setError(reason.message);
        setLoading(false);
      }
    });
    return () => { active = false; };
  }, [taskId, initialImageId]);
  const image = images[index];
  useEffect(() => {
    if (!image) return;
    setError("");
    setCopied(false);
    setCopyError("");
    if ("data" in image) {
      setUrl(`data:${image.contentType};base64,${image.data}`);
      return;
    }
    let active = true;
    setUrl("");
    bridge.request<{ url: string }>("tasks.images.get", { taskId, imageId: image.id })
      .then((result) => { if (active) setUrl(result.url); })
      .catch((reason: Error) => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [taskId, image]);

  async function copyImage() {
    if (!url || copyingRef.current) return;
    copyingRef.current = true;
    setCopying(true);
    setCopied(false);
    setCopyError("");
    try {
      if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined")
        throw new Error("当前环境不支持复制图片。");
      // 使用原图尺寸转换为剪贴板通用的 PNG，兼容 JPEG、WebP 等附件。
      const original = new Image();
      original.src = url;
      try { await original.decode(); }
      catch { throw new Error("无法读取原图，请重新打开图片后再试。"); }
      const canvas = document.createElement("canvas");
      canvas.width = original.naturalWidth;
      canvas.height = original.naturalHeight;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("无法处理图片，请重试。");
      context.drawImage(original, 0, 0);
      const png = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("无法处理图片，请重试。")), "image/png");
      });
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      setCopied(true);
    } catch (reason) {
      setCopyError(reason instanceof DOMException
        ? "复制图片失败，请保持窗口处于前台后重试。"
        : (reason as Error).message);
    } finally {
      copyingRef.current = false;
      setCopying(false);
    }
  }

  useEffect(() => {
    // 翻页或复制按钮禁用时，WebView2 可能把焦点移回页面；预览打开期间仍需接住复制快捷键。
    function handleCopy(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "c") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) void copyImage();
      }
    }
    document.addEventListener("keydown", handleCopy, true);
    return () => document.removeEventListener("keydown", handleCopy, true);
  }, [url]);

  return <dialog ref={dialog} className="task-image-dialog" aria-label="任务图片预览"
    onPointerDown={(event) => event.stopPropagation()}
    onContextMenu={(event) => event.stopPropagation()}
    onClose={onClose} onClick={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (!copying && event.key === "ArrowLeft" && index > 0) { event.preventDefault(); setIndex(index - 1); }
      if (!copying && event.key === "ArrowRight" && index < images.length - 1) { event.preventDefault(); setIndex(index + 1); }
    }}>
    <div className="section-title-row"><span>{image?.fileName ?? "任务附图"}</span>
      <div className="task-image-actions">
        <button type="button" className="secondary-button" disabled={!url || copying} title="复制图片 (Ctrl+C)" onClick={() => void copyImage()}>{copying ? "正在复制…" : "复制图片"}</button>
        <button type="button" className="secondary-button" autoFocus onClick={onClose}>关闭</button>
      </div></div>
    {error && <p role="alert" className="task-images-error">{error}</p>}
    {copyError && <p role="alert" className="task-images-error">{copyError}</p>}
    {copied && <p role="status">图片已复制，可在其他应用中粘贴。</p>}
    {loading && <p role="status">正在加载图片…</p>}
    {!loading && !error && images.length === 0 && <p>暂无图片附件</p>}
    {image && <>
      <div className="task-image-navigation">
        <button type="button" className="secondary-button" disabled={copying || index === 0} onClick={() => setIndex(index - 1)} aria-label="上一张图片">← 上一张</button>
        <span aria-live="polite">{index + 1} / {images.length}</span>
        <button type="button" className="secondary-button" disabled={copying || index === images.length - 1} onClick={() => setIndex(index + 1)} aria-label="下一张图片">下一张 →</button>
      </div>
      {!url && !error && <p role="status">正在加载原图…</p>}
      {url && <img src={url} alt={image.fileName} />}
    </>}
  </dialog>;
}
