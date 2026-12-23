import React, { useEffect, useState } from "react";
import { Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import { Button } from "../primitives/index.js";

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;

export interface ImagePreviewCanvasProps {
  src: string;
  alt: string;
  imgTestId?: string;
  onError?: () => void;
  containerClassName?: string;
  viewportClassName?: string;
  maxImageHeightClass?: string;
}

/**
 * 统一图片预览画布：内置双主题透明棋盘格底纹、缩放工具栏（缩小/放大/1:1/适应窗口）与原生分辨率读取。
 *
 * @author ding.shichen
 */
export const ImagePreviewCanvas: React.FC<ImagePreviewCanvasProps> = ({
  src,
  alt,
  imgTestId = "file-preview-image",
  onError,
  containerClassName = "",
  viewportClassName = "",
  maxImageHeightClass = "max-h-full"
}) => {
  const [zoomMode, setZoomMode] = useState<"fit" | "custom">("fit");
  const [scale, setScale] = useState<number>(1);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    setZoomMode("fit");
    setScale(1);
    setNaturalSize(null);
  }, [src]);

  const handleZoomOut = () => {
    const current = zoomMode === "fit" ? 1 : scale;
    const prevStep = [...ZOOM_STEPS].reverse().find((s) => s < current - 0.001) ?? MIN_ZOOM;
    setZoomMode("custom");
    setScale(prevStep);
  };

  const handleZoomIn = () => {
    const current = zoomMode === "fit" ? 1 : scale;
    const nextStep = ZOOM_STEPS.find((s) => s > current + 0.001) ?? MAX_ZOOM;
    setZoomMode("custom");
    setScale(nextStep);
  };

  const handleActualSize = () => {
    setZoomMode("custom");
    setScale(1);
  };

  const handleFitWindow = () => {
    setZoomMode("fit");
    setScale(1);
  };

  const isMinZoom = zoomMode === "custom" && scale <= MIN_ZOOM;
  const isMaxZoom = zoomMode === "custom" && scale >= MAX_ZOOM;
  const isActualSize = zoomMode === "custom" && Math.abs(scale - 1) < 0.001;

  const customImageStyle: React.CSSProperties | undefined =
    zoomMode === "custom"
      ? naturalSize && naturalSize.width > 0 && naturalSize.height > 0
        ? {
            width: `${Math.round(naturalSize.width * scale)}px`,
            height: `${Math.round(naturalSize.height * scale)}px`
          }
        : {
            transform: `scale(${scale})`,
            transformOrigin: "center center"
          }
      : undefined;

  return (
    <div
      data-testid="image-preview-canvas"
      data-zoom-mode={zoomMode}
      data-zoom-scale={String(scale)}
      className={`flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-subtle bg-sidebar ${containerClassName}`}
    >
      <div
        data-testid="image-preview-toolbar"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-subtle bg-elevated px-2.5 py-1.5 text-[11px]"
      >
        <div className="flex items-center gap-2 text-fg-secondary">
          {naturalSize && naturalSize.width > 0 && naturalSize.height > 0 ? (
            <span data-testid="image-preview-dimensions" className="font-code tabular-nums">
              {naturalSize.width} × {naturalSize.height}
            </span>
          ) : (
            <span data-testid="image-preview-dimensions" className="text-fg-muted">
              图片预览
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="iconXs"
            data-testid="image-zoom-out-btn"
            aria-label="缩小图片"
            title="缩小"
            disabled={isMinZoom}
            onClick={handleZoomOut}
            className="text-fg-secondary hover:text-fg disabled:opacity-40"
          >
            <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          <span
            data-testid="image-zoom-level"
            className="font-code min-w-[3.25rem] text-center text-[11px] tabular-nums text-fg"
          >
            {zoomMode === "fit" ? "适应" : `${Math.round(scale * 100)}%`}
          </span>
          <Button
            variant="ghost"
            size="iconXs"
            data-testid="image-zoom-in-btn"
            aria-label="放大图片"
            title="放大"
            disabled={isMaxZoom}
            onClick={handleZoomIn}
            className="text-fg-secondary hover:text-fg disabled:opacity-40"
          >
            <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-subtle" />
          <Button
            variant="ghost"
            size="xs"
            data-testid="image-zoom-actual-btn"
            aria-label="实际尺寸 1:1"
            aria-pressed={isActualSize}
            title="实际尺寸"
            onClick={handleActualSize}
            className={`font-code px-1.5 py-0.5 text-[10.5px] ${
              isActualSize ? "bg-active text-fg" : "text-fg-secondary hover:text-fg"
            }`}
          >
            1:1
          </Button>
          <Button
            variant="ghost"
            size="xs"
            data-testid="image-zoom-fit-btn"
            aria-label="适应窗口"
            aria-pressed={zoomMode === "fit"}
            title="适应窗口"
            onClick={handleFitWindow}
            className={`gap-1 px-1.5 py-0.5 text-[10.5px] ${
              zoomMode === "fit" ? "bg-active text-fg" : "text-fg-secondary hover:text-fg"
            }`}
          >
            <Maximize2 className="h-3 w-3" aria-hidden="true" />
            <span>适应</span>
          </Button>
        </div>
      </div>

      <div
        data-testid="image-preview-checkerboard"
        className={`slim-scroll image-checkerboard flex min-h-0 flex-1 overflow-auto p-4 ${
          zoomMode === "fit" ? "items-center justify-center" : "items-start justify-start"
        } ${viewportClassName}`}
      >
        <img
          data-testid={imgTestId}
          src={src}
          alt={alt}
          onLoad={(e) => {
            const w = e.currentTarget.naturalWidth;
            const h = e.currentTarget.naturalHeight;
            if (w > 0 && h > 0) {
              setNaturalSize({ width: w, height: h });
            }
          }}
          onError={onError}
          style={customImageStyle}
          className={
            zoomMode === "fit"
              ? `max-w-full rounded-lg object-contain ${maxImageHeightClass}`
              : "m-auto max-h-none max-w-none shrink-0 rounded-lg"
          }
        />
      </div>
    </div>
  );
};
