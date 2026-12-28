import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DraftImages, TaskImageButton } from "../src/components/TaskImages";
import { bridge } from "../src/bridge";

describe("任务图片复制", () => {
  let host: HTMLDivElement;
  let root: Root;
  const write = vi.fn();
  const drawImage = vi.fn();
  const png = new Blob(["original pixels"], { type: "image/png" });
  let convertedSize: number[];

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    write.mockReset().mockResolvedValue(undefined);
    drawImage.mockReset();
    convertedSize = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
    vi.stubGlobal("ClipboardItem", class {
      constructor(public data: Record<string, Blob>) {}
    });
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: vi.fn() });
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true, value: vi.fn().mockResolvedValue(undefined),
    });
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(1600);
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(900);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, callback) {
      convertedSize = [this.width, this.height];
      callback(png);
    });
    vi.spyOn(bridge, "request").mockImplementation(async <T,>(method: string, params?: Record<string, unknown>) => {
      if (method === "tasks.images.list") return [
        { id: 11, fileName: "截图.png", thumbnailUrl: "thumbnail-11" },
        { id: 12, fileName: "照片.webp", thumbnailUrl: "thumbnail-12" },
      ] as T;
      if (method === "tasks.images.get") return { url: `data:image/${params?.imageId === 11 ? "png" : "webp"};base64,original-${params?.imageId}` } as T;
      throw new Error(`Unexpected request: ${method}`);
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "clipboard");
    Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  });

  function button(name: string) {
    return Array.from(host.querySelectorAll("button")).find((item) => item.textContent === name)!;
  }

  async function openViewer() {
    await act(async () => root.render(<TaskImageButton taskId={7} />));
    await act(async () => host.querySelector<HTMLButtonElement>(".task-image-indicator")!.click());
  }

  it("待保存图片从点击的原图开始预览，翻页、复制和关闭都不会提交任务或写入附件", async () => {
    const images = [
      { fileName: "截图.png", contentType: "image/png", data: "original-1", thumbnail: "thumb-1" },
      { fileName: "照片.webp", contentType: "image/webp", data: "original-2", thumbnail: "thumb-2" },
    ];
    const remove = vi.fn();
    const submit = vi.fn();
    await act(async () => root.render(
      <form onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <DraftImages images={images} disabled={false} onRemove={remove} />
      </form>,
    ));
    const thumbnails = host.querySelectorAll<HTMLButtonElement>(".task-image-thumbnail");
    await act(async () => thumbnails[1].click());
    expect(host.querySelector("dialog img")?.getAttribute("src")).toBe("data:image/webp;base64,original-2");
    expect(host.querySelector("dialog")?.textContent).toContain("2 / 2");
    await act(async () => button("← 上一张").click());
    await act(async () => button("复制图片").click());
    expect(drawImage.mock.calls[0][0].src).toBe("data:image/png;base64,original-1");
    await act(async () => button("关闭").click());
    expect(host.querySelector("dialog")).toBeNull();
    expect(host.querySelectorAll(".task-image-thumbnail")).toHaveLength(2);
    expect(remove).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(bridge.request).not.toHaveBeenCalled();
    await act(async () => button("移除").click());
    expect(remove).toHaveBeenCalledWith(0);
  });

  it("复制原图尺寸的 PNG，写入剪贴板成功后才提示成功", async () => {
    let finish!: () => void;
    write.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    await openViewer();
    await act(async () => button("复制图片").click());
    expect(convertedSize).toEqual([1600, 900]);
    expect(drawImage.mock.calls[0][0].src).toContain("original-11");
    expect(write.mock.calls[0][0][0].data).toEqual({ "image/png": png });
    expect(host.textContent).not.toContain("图片已复制");
    expect(button("正在复制…").disabled).toBe(true);
    await act(async () => finish());
    expect(host.textContent).toContain("图片已复制");
    expect(button("复制图片").disabled).toBe(false);
  });

  it("翻至最后一张并失焦后 Ctrl+C 仍复制当前 WebP 图片，且不触发外层快捷键或重复复制", async () => {
    await openViewer();
    await act(async () => button("复制图片").click());
    await act(async () => button("下一张 →").click());
    expect(host.textContent).not.toContain("图片已复制");
    write.mockClear();
    const outerKeyDown = vi.fn();
    document.body.addEventListener("keydown", outerKeyDown);
    const key = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      document.body.dispatchEvent(key);
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }));
    });
    document.body.removeEventListener("keydown", outerKeyDown);
    expect(key.defaultPrevented).toBe(true);
    expect(outerKeyDown).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(drawImage.mock.lastCall![0].src).toContain("image/webp;base64,original-12");
    expect(write.mock.calls[0][0][0].data["image/png"]).toBe(png);
    await act(async () => host.querySelector("dialog")!.dispatchEvent(new KeyboardEvent("keydown", {
      key: "c", ctrlKey: true, repeat: true, bubbles: true,
    })));
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("关闭图片预览后不再拦截 Ctrl+C", async () => {
    await openViewer();
    await act(async () => button("关闭").click());
    const key = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => document.body.dispatchEvent(key));
    expect(key.defaultPrevented).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it("原图加载中不复制上一张图片", async () => {
    await openViewer();
    const request = bridge.request.bind(bridge);
    let finish!: (result: { url: string }) => void;
    vi.spyOn(bridge, "request").mockImplementation(<T,>(method: string, params?: Record<string, unknown>) =>
      method === "tasks.images.get"
        ? new Promise<T>((resolve) => { finish = resolve as typeof finish; })
        : request<T>(method, params));
    await act(async () => button("下一张 →").click());
    expect(button("复制图片").disabled).toBe(true);
    await act(async () => host.querySelector("dialog")!.dispatchEvent(new KeyboardEvent("keydown", {
      key: "c", ctrlKey: true, bubbles: true,
    })));
    expect(write).not.toHaveBeenCalled();
    await act(async () => finish({ url: "data:image/webp;base64,original-12" }));
    expect(button("复制图片").disabled).toBe(false);
  });

  it("剪贴板拒绝写入时显示失败并允许重试", async () => {
    write.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    await openViewer();
    await act(async () => button("复制图片").click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("复制图片失败");
    expect(host.textContent).not.toContain("图片已复制");
    expect(button("复制图片").disabled).toBe(false);
    await act(async () => button("复制图片").click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("图片已复制");
  });

  it("损坏图片不能复制或误报成功", async () => {
    vi.mocked(HTMLImageElement.prototype.decode).mockRejectedValue(new DOMException("bad image", "EncodingError"));
    await openViewer();
    await act(async () => button("复制图片").click());
    expect(write).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.textContent).not.toContain("图片已复制");
  });

  it("没有剪贴板接口时明确提示失败", async () => {
    Reflect.deleteProperty(navigator, "clipboard");
    await openViewer();
    await act(async () => button("复制图片").click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("当前环境不支持复制图片。");
    expect(write).not.toHaveBeenCalled();
  });
});
