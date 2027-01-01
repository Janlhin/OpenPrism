// #328 图片附件异步编码与单份常驻：node 环境注入浏览器 API 替身，全程确定性、无真实计时。
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileToAttachment, toAttachmentInputs } from "./Attachments";

/** Node 无 FileReader：按 Blob 真实字节产出 data URL，供发送时 base64 转换使用 */
class NodeFileReader {
  result: string | null = null;
  error: Error | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then(
      (buffer) => {
        this.result = `data:${blob.type};base64,${btoa(String.fromCharCode(...new Uint8Array(buffer)))}`;
        this.onload?.();
      },
      (error: Error) => {
        this.error = error;
        this.onerror?.();
      },
    );
  }
}

function stubBitmap(width = 2560, height = 1280) {
  const close = vi.fn();
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width, height, close })),
  );
  return close;
}

function stubOffscreenCanvas(blob: Blob, convertToBlob?: () => Promise<Blob>) {
  const drawImage = vi.fn();
  const convert = vi.fn(convertToBlob ?? (async () => blob));
  const sizes: [number, number][] = [];
  class OffscreenCanvasStub {
    constructor(width: number, height: number) {
      sizes.push([width, height]);
    }
    getContext() {
      return { drawImage };
    }
    convertToBlob() {
      return convert();
    }
  }
  vi.stubGlobal("OffscreenCanvas", OffscreenCanvasStub);
  return { drawImage, convert, sizes };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("图片附件异步编码（#328）", () => {
  it("OffscreenCanvas 异步编码：只常驻一份 Blob，预览 object URL 指向它，bitmap 及时关闭", async () => {
    const encoded = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/webp" });
    const close = stubBitmap();
    const canvas = stubOffscreenCanvas(encoded);
    vi.stubGlobal("FileReader", NodeFileReader);
    const createObjectUrl = vi.spyOn(URL, "createObjectURL");

    const item = await fileToAttachment(new File(["original"], "big.png", { type: "image/png" }));

    expect(canvas.sizes).toEqual([[1280, 640]]);
    expect(canvas.drawImage).toHaveBeenCalledTimes(1);
    expect(canvas.convert).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(item.kind).toBe("image");
    expect(item.mediaType).toBe("image/webp");
    expect(item.bytes).toBe(4);
    expect(item.blob).toBe(encoded);
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(createObjectUrl).toHaveBeenCalledWith(encoded);
    expect(item.preview).toBe(createObjectUrl.mock.results[0]?.value);
    expect(item).not.toHaveProperty("dataBase64");

    // 发送时才转 base64，且请求与乐观气泡复用同一份结果
    const inputs = await toAttachmentInputs([item]);
    expect(inputs).toEqual([
      { kind: "image", name: "big.png", mediaType: "image/webp", dataBase64: btoa("\x01\x02\x03\x04") },
    ]);
  });

  it("无 OffscreenCanvas 时降级 HTMLCanvasElement.toBlob，不调用同步 toDataURL", async () => {
    const encoded = new Blob([new Uint8Array([9, 8])], { type: "image/png" });
    const close = stubBitmap(640, 480);
    vi.stubGlobal("OffscreenCanvas", undefined);
    const drawImage = vi.fn();
    const toBlob = vi.fn((cb: (blob: Blob | null) => void) => cb(encoded));
    const toDataURL = vi.fn(() => {
      throw new Error("不应走同步 toDataURL");
    });
    vi.stubGlobal("document", {
      createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage }), toBlob, toDataURL }),
    });
    vi.stubGlobal("FileReader", NodeFileReader);
    vi.spyOn(URL, "createObjectURL");

    const item = await fileToAttachment(new File(["original"], "old.jpeg", { type: "image/jpeg" }));

    expect(toBlob).toHaveBeenCalledTimes(1);
    expect(toDataURL).not.toHaveBeenCalled();
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(item.mediaType).toBe("image/png"); // 浏览器不支持 WebP 时回落到 PNG，类型与字节一致
    expect(item.bytes).toBe(2);
    expect(item.blob).toBe(encoded);
    expect(item).not.toHaveProperty("dataBase64");
  });

  it("编码失败就地抛出且仍释放 bitmap", async () => {
    const close = stubBitmap(100, 100);
    stubOffscreenCanvas(new Blob([], { type: "image/webp" }), async () => {
      throw new Error("编码失败");
    });
    vi.stubGlobal("FileReader", NodeFileReader);

    await expect(fileToAttachment(new File(["x"], "bad.png", { type: "image/png" }))).rejects.toThrow("编码失败");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("缺少 createImageBitmap 时明确失败，不静默降级", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    await expect(fileToAttachment(new File(["x"], "no-decoder.png", { type: "image/png" }))).rejects.toThrow(
      "当前浏览器不支持异步图片解码",
    );
  });
});

describe("附件校验语义保持不变", () => {
  it("拒绝 SVG、不支持的图片类型、超过 10MB 的原图", async () => {
    await expect(fileToAttachment(new File(["<svg/>"], "a.svg", { type: "image/svg+xml" }))).rejects.toThrow("SVG");
    await expect(fileToAttachment(new File(["x"], "a.bmp", { type: "image/bmp" }))).rejects.toThrow("不支持");
    const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "huge.png", { type: "image/png" });
    await expect(fileToAttachment(big)).rejects.toThrow("超过 10MB");
  });

  it("文本附件按 UTF-8 内联，二进制与非法编码拒绝", async () => {
    const text = await fileToAttachment(new File(["hello 世界"], "note.md", { type: "text/markdown" }));
    expect(text.kind).toBe("file");
    expect(text.text).toBe("hello 世界");
    expect(text.bytes).toBe(12);
    expect(await toAttachmentInputs([text])).toEqual([
      { kind: "file", name: "note.md", mediaType: "text/markdown", text: "hello 世界" },
    ]);
    await expect(fileToAttachment(new File(["a\0b"], "bin.dat", { type: "application/octet-stream" }))).rejects.toThrow(
      "二进制格式",
    );
    await expect(
      fileToAttachment(new File([new Uint8Array([0xff, 0xfe])], "gbk.txt", { type: "text/plain" })),
    ).rejects.toThrow("不是 UTF-8 文本");
  });
});
