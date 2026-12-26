// 画板连线：贝塞尔 + 区域徽标（悬浮信息同连线）；选中的用户连线在中点显示 ×，点击断开（走与 Delete 相同的删除流程）。
import { BaseEdge, EdgeLabelRenderer, getBezierPath, useReactFlow, type EdgeProps, type EdgeTypes } from "@xyflow/react";
import { memo } from "react";
import type { HoverInfo } from "../core/hoverInfo";
import type { PortRef } from "../core/board";
import { useBoardActions } from "./context";
import { HoverButton } from "./hoverInfo";
import { CloseIcon } from "./icons";

const BoardEdgeView = memo(function BoardEdgeView({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  label,
  selected,
  deletable,
  style,
  markerEnd,
  interactionWidth,
  data,
}: EdgeProps) {
  const flow = useReactFlow();
  const { editRegion } = useBoardActions();
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const showCut = selected && deletable !== false;
  const edgeRef = data?.edgeRef as { from: PortRef; to: PortRef } | undefined;
  return (
    <>
      <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd} interactionWidth={interactionWidth} />
      {(label || showCut) && (
        <EdgeLabelRenderer>
          <div className="edge-midpoint nodrag nopan" style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}>
            {label && (
              <HoverButton
                type="button"
                className="edge-badge nodrag nopan"
                aria-label={`编辑连线区域（${String(label)}）`}
                info={(data?.hover as HoverInfo | undefined) ?? null}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  if (edgeRef) editRegion(edgeRef.to[0], edgeRef);
                }}
              >
                {label}
              </HoverButton>
            )}
            {showCut && (
              <button className="edge-cut" aria-label="断开连线" onClick={() => void flow.deleteElements({ edges: [{ id }] })}>
                <CloseIcon size={12} />
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

export const edgeTypes: EdgeTypes = { default: BoardEdgeView };
