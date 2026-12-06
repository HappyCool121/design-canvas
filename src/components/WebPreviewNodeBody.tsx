import type { WebPreviewNode } from "../../shared/types";

interface WebPreviewNodeBodyProps {
  node: WebPreviewNode;
  interactive: boolean;
}

export function WebPreviewNodeBody({ node, interactive }: WebPreviewNodeBodyProps) {
  const isResponsive = node.viewportPreset === "responsive";
  const virtualW = isResponsive ? Math.max(200, Math.round(node.width)) : Math.max(240, node.viewportWidth);
  const virtualH = isResponsive ? Math.max(160, Math.round(node.height)) : Math.max(200, node.viewportHeight);

  const scaleX = node.width / virtualW;
  const scaleY = node.height / virtualH;

  const iframeSrc =
    node.source.kind === "url"
      ? node.source.url
      : `/previews/${encodeURIComponent(node.id)}?rev=${node.revision}`;

  return (
    <div className="relative h-full w-full overflow-clip rounded-[11px] bg-white">
      <iframe
        key={`${node.id}-${node.revision}`}
        title={node.title}
        src={iframeSrc}
        sandbox="allow-scripts allow-forms allow-popups allow-modals allow-same-origin"
        style={{
          width: virtualW,
          height: virtualH,
          transform: `scale(${scaleX}, ${scaleY})`,
          transformOrigin: "0 0",
        }}
        className={`absolute left-0 top-0 block border-0 bg-white ${
          interactive ? "pointer-events-auto" : "pointer-events-none"
        }`}
      />

      {/* Pointer shield in Annotate/Select mode so dragging, zooming & pin drops work seamlessly */}
      {!interactive && <div className="absolute inset-0 bg-transparent" />}
    </div>
  );
}
