"use client";

import { useMemo, useState, useEffect, useCallback, useRef } from "react";
import Image from "next/image";

const EMPTY_PROVIDERS = [];
const EMPTY_REQUESTS = [];
import {
  ReactFlow,
  Handle,
  Position,
  Controls,
  BaseEdge,
  getBezierPath,
  useStore,
  useUpdateNodeInternals,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { getProviderIconSrc, markProviderIconMissing } from "@/shared/utils/providerIcon";
import styles from "./ProviderTopology.module.css";

// Force-stop FE animation if a provider stays active longer than this
const FE_ACTIVE_TIMEOUT_MS = 60000;
const FE_ACTIVE_TICK_MS = 1000;
const FIT_VIEW_OPTS = { padding: 0.2, duration: 200 };

// Energy orbs + electric sparks along active edges (trimmed for GPU perf)
const KAME_PARTICLE_COUNT = 3;
const SPARK_COUNT = 2;

function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  return reduced;
}

function getProviderConfig(providerId) {
  return AI_PROVIDERS[providerId] || { color: "#6b7280", name: providerId };
}

// Custom provider node - rectangle with image + name
function ProviderNode({ data }) {
  const { providerId, label, color, imageUrl, textIcon, active } = data;
  const [imgError, setImgError] = useState(false);
  return (
    <div
      className="flex items-center gap-2.5 px-4 py-2.5 rounded-lg border-2 transition-all duration-300 bg-bg"
      style={{
        borderColor: active ? color : "var(--color-border)",
        boxShadow: active ? `0 0 16px ${color}40` : "none",
        minWidth: "150px",
      }}
    >
      <Handle type="target" position={Position.Top} id="top" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="target" position={Position.Bottom} id="bottom" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="target" position={Position.Left} id="left" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="target" position={Position.Right} id="right" className="!bg-transparent !border-0 !w-0 !h-0" />

      {/* Provider icon */}
      <div
        className="w-8 h-8 rounded-md flex items-center justify-center shrink-0"
        style={{ backgroundColor: `${color}15` }}
      >
        {providerId === "a6api" || providerId === "a6api-cli" ? (
          <span
            className="a6api-custom-logo"
            style={{
              width: "24px",
              height: "24px",
              borderRadius: "50%",
              display: "grid",
              placeItems: "center",
              position: "relative",
              overflow: "hidden",
              color: "var(--navy, #1F2937)",
              fontSize: "9px",
              fontWeight: "bold",
              letterSpacing: 0,
              background: "radial-gradient(circle at 34% 28%, rgba(255, 255, 255, .38), transparent 22%), conic-gradient(from 210deg, #3157ff, #16b8a6, #74c86a, #3157ff)",
              boxShadow: "0 4px 8px #3157ff38",
              isolation: "isolate",
            }}
          >
            <span>A6</span>
          </span>
        ) : imageUrl && !imgError ? (
          <Image
            src={imageUrl}
            alt={label}
            className="w-6 h-6 rounded-sm object-contain"
            width={24}
            height={24}
            unoptimized
            onError={() => {
              const m = imageUrl?.match(/^\/providers\/([^/]+)\.(png|webp)$/i);
              if (m) markProviderIconMissing(m[1]);
              setImgError(true);
            }}
          />
        ) : (
          <span className="text-sm font-bold" style={{ color }}>{textIcon}</span>
        )}
      </div>

      {/* Provider name */}
      <span
        className="text-base font-medium truncate"
        style={{ color: active ? color : "var(--color-text)" }}
      >
        {label}
      </span>

      {/* Active indicator */}
      {active && (
        <span className="relative flex h-2 w-2 shrink-0">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full opacity-75" style={{ backgroundColor: color }} />
          <span className="relative inline-flex rounded-full h-2 w-2" style={{ backgroundColor: color }} />
        </span>
      )}
    </div>
  );
}


// Center 9Router node — pulse/glow on card only (no expanding rings)
function RouterNode({ data }) {
  const powering = (data.activeCount || 0) > 0;
  return (
      <div
      className={`relative z-[1] flex items-center justify-center px-5 py-3 rounded-xl border-2 min-w-[130px] ${
        powering
          ? "topology-router-core border-yellow-300 bg-gradient-to-br from-primary/30 via-yellow-400/20 to-cyan-400/25"
          : "border-primary bg-primary/5 shadow-md"
      }`}
    >
      {powering && <span aria-hidden className={styles.routerAura} />}
      <Handle type="source" position={Position.Top} id="top" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="source" position={Position.Bottom} id="bottom" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="source" position={Position.Left} id="left" className="!bg-transparent !border-0 !w-0 !h-0" />
      <Handle type="source" position={Position.Right} id="right" className="!bg-transparent !border-0 !w-0 !h-0" />

      <img
        src="/favicon.svg"
        alt="VansAI"
        className={`w-6 h-6 mr-2 ${powering ? "topology-router-icon" : ""}`}
        loading="lazy"
        decoding="async"
        width={24}
        height={24}
      />
      <span className={`text-sm font-bold ${powering ? "topology-router-label text-yellow-300" : "text-primary"}`}>
        VansAI
      </span>
      {data.activeCount > 0 && (
        <span className="ml-2 px-1.5 py-0.5 rounded-full bg-yellow-400 text-black text-xs font-bold topology-router-badge">
          {data.activeCount}
        </span>
      )}
    </div>
  );
}


// Active: electric kame beam (multi-layer stroke + sparks). Idle/last/error: solid BaseEdge.
function TopologyEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style = {},
  data,
}) {
  const [edgePath] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  const active = !!data?.active;
  const reduceMotion = !!data?.reduceMotion;
  const stroke = style.stroke || "var(--color-border)";
  const gradientId = `topology-gradient-${id}`;

  if (!active) {
    return <BaseEdge id={id} path={edgePath} style={{ ...style, stroke }} />;
  }

  return (
    <g className="topology-edge-electric">
      <defs>
        <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#22d3ee" />
          <stop offset="55%" stopColor="#fbbf24" />
          <stop offset="100%" stopColor="#22d3ee" />
        </linearGradient>
      </defs>
      {/* Outer glow */}
      <path
        d={edgePath}
        fill="none"
        stroke={`url(#${gradientId})`}
        strokeWidth={10}
        strokeOpacity={0.32}
        strokeLinecap="round"
        className={reduceMotion ? undefined : "topology-edge-halo"}
      />
      {/* Mid plasma */}
      <path
        d={edgePath}
        fill="none"
        stroke={`url(#${gradientId})`}
        strokeWidth={5}
        strokeOpacity={0.9}
        strokeLinecap="round"
        className={reduceMotion ? undefined : "topology-edge-plasma"}
      />
      {/* Hot white core */}
      <BaseEdge
        id={id}
        path={edgePath}
        style={{ stroke: "#f8fafc", strokeWidth: 2.4, opacity: 1 }}
        className={reduceMotion ? undefined : "topology-edge-kame"}
      />
      {!reduceMotion && (
        <>
          {/* Energy orbs */}
          {Array.from({ length: KAME_PARTICLE_COUNT }, (_, i) => (
            <circle
              key={`${id}-p-${i}`}
              r={i % 2 === 0 ? 4 : 2.5}
              fill={i % 3 === 0 ? "#fde047" : i % 3 === 1 ? "#67e8f9" : "#fff"}
              opacity={0.95}
            >
              <animateMotion
                dur={`${0.4 + i * 0.08}s`}
                repeatCount="indefinite"
                path={edgePath}
                begin={`${i * 0.09}s`}
              />
            </circle>
          ))}
          {/* Electric sparks */}
          {Array.from({ length: SPARK_COUNT }, (_, i) => (
            <circle
              key={`${id}-s-${i}`}
              r={1.8}
              fill="#e0f2fe"
              opacity={0}
            >
              <animate
                attributeName="opacity"
                values="0;1;0;0;1;0"
                dur={`${0.35 + (i % 3) * 0.1}s`}
                begin={`${i * 0.07}s`}
                repeatCount="indefinite"
              />
              <animateMotion
                dur={`${0.28 + i * 0.05}s`}
                repeatCount="indefinite"
                path={edgePath}
                begin={`${i * 0.11}s`}
              />
            </circle>
          ))}
        </>
      )}
    </g>
  );
}

const nodeTypes = { provider: ProviderNode, router: RouterNode };
const edgeTypes = { topology: TopologyEdge };

// Grace period before forcing a DOM re-measure of nodes xyflow lost track of.
const REMEASURE_DELAY_MS = 250;

// Ids of rendered nodes that xyflow has no handle bounds for (= not measured).
const unmeasuredNodeIds = (s) => {
  const ids = [];
  s.nodeLookup.forEach((n) => {
    if (!n.hidden && !n.internals.handleBounds) ids.push(n.id);
  });
  return ids.join(",");
};

// Safety net: if xyflow drops node measurements after ResizeObserver already
// reported the current size, force a DOM re-measure so nodes/edges stay visible.
function MeasurementGuard() {
  const missing = useStore(unmeasuredNodeIds);
  const updateNodeInternals = useUpdateNodeInternals();
  useEffect(() => {
    if (!missing) return undefined;
    const id = setTimeout(() => updateNodeInternals(missing.split(",")), REMEASURE_DELAY_MS);
    return () => clearTimeout(id);
  }, [missing, updateNodeInternals]);
  return null;
}

// Place N nodes evenly along an ellipse around the router center.
function buildLayout(providers, activeSet, lastSet, errorSet, reduceMotion = false) {
  const nodeW = 180;
  const nodeH = 30;
  const routerW = 120;
  const routerH = 44;
  const nodeGap = 24;

  const count = providers.length;

  // Compute rx so arc spacing between nodes >= nodeW + nodeGap
  const minRx = ((nodeW + nodeGap) * count) / (2 * Math.PI);
  const rx = Math.max(320, minRx);
  const ry = Math.max(200, rx * 0.55); // ellipse ratio ~0.55
  if (count === 0) {
    return {
      nodes: [{ id: "router", type: "router", position: { x: 0, y: 0 }, data: { activeCount: 0 }, draggable: false }],
      edges: [],
    };
  }

  const nodes = [];
  const edges = [];

  nodes.push({
    id: "router",
    type: "router",
    position: { x: -routerW / 2, y: -routerH / 2 },
    data: { activeCount: activeSet.size },
    draggable: false,
  });

  const edgeStyle = (active, last, error) => {
    if (error) return { stroke: "#ef4444", strokeWidth: 2.5, opacity: 0.9 };
    if (active) return { stroke: "#22d3ee", strokeWidth: 3.5, opacity: 1 };
    if (last) return { stroke: "#f59e0b", strokeWidth: 2, opacity: 0.7 };
    return { stroke: "var(--color-border)", strokeWidth: 1, opacity: 0.3 };
  };

  providers.forEach((p, i) => {
    const config = getProviderConfig(p.provider);
    const active = activeSet.has(p.provider?.toLowerCase());
    const last = !active && lastSet.has(p.provider?.toLowerCase());
    const error = !active && errorSet.has(p.provider?.toLowerCase());
    const nodeId = `provider-${p.provider}`;
    const data = {
      providerId: p.provider,
      label: (config.name !== p.provider ? config.name : null) || p.nodeName || p.name || p.provider,
      color: config.color || "#6b7280",
      imageUrl: getProviderIconSrc(p.provider),
      textIcon: config.textIcon || (p.provider || "?").slice(0, 2).toUpperCase(),
      active,
    };

    // Distribute evenly starting from top (−π/2), clockwise
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / count;
    const cx = rx * Math.cos(angle);
    const cy = ry * Math.sin(angle);

    // Pick router handle closest to the node direction
    let sourceHandle, targetHandle;
    if (Math.abs(angle + Math.PI / 2) < Math.PI / 4 || Math.abs(angle - 3 * Math.PI / 2) < Math.PI / 4) {
      sourceHandle = "top"; targetHandle = "bottom";
    } else if (Math.abs(angle - Math.PI / 2) < Math.PI / 4) {
      sourceHandle = "bottom"; targetHandle = "top";
    } else if (cx > 0) {
      sourceHandle = "right"; targetHandle = "left";
    } else {
      sourceHandle = "left"; targetHandle = "right";
    }

    nodes.push({
      id: nodeId,
      type: "provider",
      position: { x: cx - nodeW / 2, y: cy - nodeH / 2 },
      data,
      draggable: false,
    });

    edges.push({
      id: `e-${nodeId}`,
      type: "topology",
      source: "router",
      sourceHandle,
      target: nodeId,
      targetHandle,
      // Built-in animated uses stroke-dasharray (CPU-heavy); use particle beam instead
      animated: false,
      data: { active, reduceMotion },
      style: edgeStyle(active, last, error),
    });
  });

  return { nodes, edges };
}

export default function ProviderTopology({ providers = EMPTY_PROVIDERS, activeRequests = EMPTY_REQUESTS, lastProvider = "", errorProvider = "" }) {
  // Serialize to stable string keys so useMemo only re-runs when values actually change
  const activeKey = useMemo(
    () => activeRequests.flatMap((r) => { const p = r.provider?.toLowerCase(); return p ? [p] : []; }).sort().join(","),
    [activeRequests]
  );
  const lastKey = lastProvider?.toLowerCase() || "";
  const errorKey = errorProvider?.toLowerCase() || "";

  const rawActiveSet = useMemo(() => new Set(activeKey ? activeKey.split(",") : []), [activeKey]);
  const lastSet = useMemo(() => new Set(lastKey ? [lastKey] : []), [lastKey]);
  const errorSet = useMemo(() => new Set(errorKey ? [errorKey] : []), [errorKey]);

  // Track firstSeen per active provider; drop provider if running too long (BE stuck)
  const [firstSeen, setFirstSeen] = useState({});
  const [activeSet, setActiveSet] = useState(new Set());
  const [tick, setTick] = useState(0);

  // Tracks when each provider became active so we can drop providers that
  // are stuck (e.g. backend never marked them done). State (not ref) so
  // downstream useEffects can react to changes.
  useEffect(() => {
    const now = Date.now();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- updater pattern avoids stale state; cascading renders are intentional here.
    setFirstSeen((prev) => {
      const next = { ...prev };
      for (const p of rawActiveSet) {
        if (!next[p]) next[p] = now;
      }
      for (const p of Object.keys(next)) {
        if (!rawActiveSet.has(p)) delete next[p];
      }
      return next;
    });
  }, [rawActiveSet]);

  useEffect(() => {
    if (rawActiveSet.size === 0) return;
    const id = setInterval(() => setTick((t) => t + 1), FE_ACTIVE_TICK_MS);
    return () => clearInterval(id);
  }, [rawActiveSet]);

  // Compute filtered activeSet in an effect so Date.now() is not called
  // during render. tick + firstSeen + rawActiveSet all trigger recompute.
  useEffect(() => {
    void tick; // re-run on tick
    const now = Date.now();
    const filtered = new Set();
    for (const p of rawActiveSet) {
      const ts = firstSeen[p];
      if (!ts || now - ts < FE_ACTIVE_TIMEOUT_MS) filtered.add(p);
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Date.now() is not allowed during render; computed in effect so render stays pure.
    setActiveSet(filtered);
  }, [rawActiveSet, tick, firstSeen]);

  const reduceMotion = usePrefersReducedMotion();
  const { nodes: layoutNodes, edges } = useMemo(
    () => buildLayout(providers, activeSet, lastSet, errorSet, reduceMotion),
    [providers, activeSet, lastSet, errorSet, reduceMotion]
  );

  // Persist xyflow's reported node measurements across layout rebuilds so
  // nodes stay measured, edges remain drawn, and fitView sees every node.
  const [measuredById, setMeasuredById] = useState({});
  const onNodesChange = useCallback((changes) => {
    const updates = {};
    let any = false;
    for (const c of changes) {
      if (c.type === "dimensions" && c.dimensions?.width > 0 && c.dimensions?.height > 0) {
        updates[c.id] = { width: c.dimensions.width, height: c.dimensions.height };
        any = true;
      }
    }
    if (!any) return;
    setMeasuredById((prev) => {
      const changed = Object.entries(updates).some(([id, d]) => prev[id]?.width !== d.width || prev[id]?.height !== d.height);
      return changed ? { ...prev, ...updates } : prev;
    });
  }, []);
  const nodes = useMemo(
    () => layoutNodes.map((n) => (measuredById[n.id] ? { ...n, measured: measuredById[n.id] } : n)),
    [layoutNodes, measuredById]
  );

  // Stable key — only remount when provider list changes
  const providersKey = useMemo(
    () => providers.map((p) => p.provider).sort().join(","),
    [providers]
  );

  const rfInstance = useRef(null);
  const containerRef = useRef(null);
  const onInit = useCallback((instance) => {
    rfInstance.current = instance;
    setTimeout(() => instance.fitView(FIT_VIEW_OPTS), 50);
  }, []);

  // Re-fit on container resize (debounced to avoid thrashing during window drag)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let timer;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (rfInstance.current) rfInstance.current.fitView(FIT_VIEW_OPTS);
      }, 120);
    });
    ro.observe(el);
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, []);

  // Re-fit when node count/layout changes
  useEffect(() => {
    if (rfInstance.current) {
      const id = setTimeout(() => rfInstance.current.fitView(FIT_VIEW_OPTS), 50);
      return () => clearTimeout(id);
    }
  }, [nodes.length]);

  return (
    <div ref={containerRef} className="h-[320px] w-full min-w-0 rounded-lg border border-border bg-bg-subtle/30 sm:h-[480px]">
      {providers.length === 0 ? (
        <div className="h-full flex items-center justify-center text-text-muted text-sm">
          No providers connected
        </div>
      ) : (
        <ReactFlow
          key={providersKey}
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={FIT_VIEW_OPTS}
          minZoom={0.1}
          maxZoom={2}
          onInit={onInit}
          proOptions={{ hideAttribution: true }}
          panOnDrag
          zoomOnScroll
          zoomOnPinch
          zoomOnDoubleClick
          preventScrolling={false}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
        >
          <Controls showInteractive={false} className="react-flow-controls-custom" />
          <MeasurementGuard />
        </ReactFlow>
      )}
    </div>
  );
}

