import { css, html, nothing, svg, type PropertyDeclarations, type PropertyValues, type TemplateResult } from "lit";
import { RuleDevices } from "./data";
import { layoutChildren } from "./layouts";
import { LayoutDraft, type MoveResult } from "./layout-edit";
import { LINK_STYLE_FIELD, OrthogonalRouter, pathData, pathMiddle, type Point } from "./routing";
import { frontPanelStyles, portSummary, renderFrontPanel, usedPorts } from "./ports";
import {
  CmrEntryCard,
  ENTRY_FIELD,
  PICTURE_FIELDS,
  PICTURE_LABELS,
  STATUS_LABEL,
  baseStyles,
  deepLinkParams,
  deviceStatus,
  deviceVisual,
  deviceMatches,
  formatCounter,
  formatDuration,
  labelsFrom,
  modelCode,
  modelName,
  moreInfo,
  navigate,
  pairingHint,
  viewPath,
  type Status,
} from "./shared";
import type { CmrDevice, CmrEntry, CmrLink, CmrNode, HassLike, PortEnd } from "./types";

interface TopologyConfig {
  type: string;
  entry_id?: string;
  layout?: string;
  title?: string;
  /** Minimum map height in px; the map grows to fit the layout's shape. */
  height?: number;
  /** Upper bound for that growth in px (default: 85 % of the window). */
  max_height?: number;
  show_ports?: boolean;
  show_comments?: boolean;
  link_style?: "straight" | "elbow";
  /** The layout's background picture: opacity in percent (default 50), and repeated or not. */
  background_opacity?: number;
  background_tile?: boolean;
  /** Icons for layout (building) nodes by name, e.g. { House: "mdi:home" }. */
  icons?: Record<string, string>;
  /** Dashboard views to link into (the strategy sets `devices`). */
  views?: { devices?: string };
}

// Level of detail by zoom: status dots below DOTS_BELOW, names only below
// NAMES_BELOW, full cards above. A click waits CLICK_DELAY ms for a double-click.
const DOTS_BELOW = 0.4;
const NAMES_BELOW = 0.7;
const CLICK_DELAY = 250;

const NODE_W = 184;
const NODE_H = 62;
const PAD = 48;
/** Snap to grid step in layout units; the map's dots mark it. */
const SNAP = 20;
/** The dots spread out (doubling) while zoomed out, never closer than this many pixels. */
const MIN_DOT_GAP = 12;
const AUTO = "__auto__";

interface PlacedNode {
  id: string;
  restId?: string;
  name: string;
  x: number;
  y: number;
  kind: "device" | "site" | "unknown";
  device?: CmrDevice;
  target?: string;
  site?: { online: number; total: number; status: Status; comment: string | null };
}

interface Scene {
  origin: Point;
  layout: string;
  nodes: PlacedNode[];
  links: CmrLink[];
  width: number;
  height: number;
  /** The layout's background picture, in map coordinates. */
  picture?: { x: number; y: number; w: number; h: number; url: string };
}

/**
 * Pictures fetched with the user's credentials, as object URLs. A server
 * URL names one version of a picture, so each is fetched once per page.
 */
const pictures = new Map<string, { src?: string; waiting: Set<() => void> }>();

function pictureSrc(hass: HassLike, url: string, ready: () => void): string | undefined {
  let item = pictures.get(url);
  if (!item) {
    const entry: { src?: string; waiting: Set<() => void> } = { waiting: new Set() };
    pictures.set(url, item = entry);
    (hass.fetchWithAuth ? hass.fetchWithAuth(url) : fetch(url))
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((blob) => { entry.src = URL.createObjectURL(blob); })
      .catch((err) => {
        console.warn("cmr: layout picture failed", url, err);
        setTimeout(() => pictures.delete(url), 30_000); // try again later
      })
      .finally(() => { entry.waiting.forEach((fn) => fn()); entry.waiting.clear(); });
  }
  if (!item.src) item.waiting.add(ready);
  return item.src;
}

const DEFAULT_SITE_ICON = "mdi:map-marker-radius-outline";

type Medium = "fiber" | "copper" | "wireless" | "logical";
type LinkKind = Medium | "uplink" | "unknown";

const KIND_LABEL: Record<LinkKind, string> = {
  fiber: "Fiber (SFP)",
  copper: "Ethernet",
  wireless: "Wireless",
  logical: "Logical interface",
  uplink: "Link between layouts",
  unknown: "No ports detected",
};
const LEGEND_KINDS: LinkKind[] = ["copper", "fiber", "wireless", "unknown"];

/**
 * Medium of an interface, from the router's default interface names. A
 * renamed port falls back to "logical" and is drawn dashed.
 */
function portMedium(name: string): Medium {
  if (/^q?sfp/i.test(name)) return "fiber";
  if (/^(ether|combo)/i.test(name)) return "copper";
  if (/^(wifi|wlan|wl\d)/i.test(name)) return "wireless";
  return "logical";
}

type PortPair = { a: PortEnd; b: PortEnd };

/** The device cable that joins two layouts, oriented from the first. */
type Cable = { ports: PortPair[]; names: [string, string] };

interface LinkInfo {
  link: CmrLink;
  a: PlacedNode;
  b: PlacedNode;
  state: "up" | "down" | "unknown";
  kind: LinkKind;
  // Detected ports oriented a -> b; for a link between two layouts, those of
  // the device cable that joins them.
  ports: PortPair[];
  // Names to show for each end's ports (devices, also for layout links).
  endNames: [string, string];
  // PoE: the node whose port supplies power, and the node it powers.
  poe?: { from: PlacedNode; to: PlacedNode; port: string };
}

/** Everything derived from one snapshot for one layout, reused until either changes. */
interface SceneMemo {
  entry: CmrEntry;
  path: string;
  byKey: Map<string, CmrDevice>;
  devicesIn: Map<string, CmrDevice[]>;
  cables: Map<string, Cable | undefined>;
  /** Sub-layouts of each layout (`layoutChildren`), built on first use. */
  children?: Map<string, string[]>;
  scene?: Scene;
}

type Box = { x0: number; y0: number; x1: number; y1: number };

function boxesOverlap(a: Box, b: Box, margin = 3): boolean {
  return a.x0 < b.x1 + margin && b.x0 < a.x1 + margin && a.y0 < b.y1 + margin && b.y0 < a.y1 + margin;
}

/** Where a ray from a node's centre leaves its box, pushed out by `gap`. */
function edgePoint(cx: number, cy: number, dx: number, dy: number, gap: number) {
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const t = Math.min(
    ux ? NODE_W / 2 / Math.abs(ux) : Infinity,
    uy ? NODE_H / 2 / Math.abs(uy) : Infinity,
  );
  return { x: cx + ux * (t + gap), y: cy + uy * (t + gap), ux, uy };
}

export class CmrTopologyCard extends CmrEntryCard<TopologyConfig> {
  static properties: PropertyDeclarations = {
    _path: { state: true },
    _hover: { state: true },
    _hoverLink: { state: true },
    _view: { state: true },
    _autoHeight: { state: true },
    _alert: { state: true },
    _rebuild: { state: true },
    _reboot: { state: true },
    _pinned: { state: true },
    _find: { state: true },
    _copied: { state: true },
    _edit: { state: true },
    _saving: { state: true },
    _editMessage: { state: true },
    _snap: { state: true },
    _selection: { state: true },
    _pictureMode: { state: true },
    _box: { state: true },
  };

  declare _path: string[];
  declare _hover?: { node: PlacedNode; x: number; y: number };
  declare _hoverLink?: { info: LinkInfo; x: number; y: number };
  declare _view: { x: number; y: number; k: number };
  /** Height that shows the layout at full width, within height … max_height. */
  declare _autoHeight?: number;
  /** Alert rule id from the page URL: its devices stay lit, the rest dim. */
  declare _alert: string;
  /** The device popover opened by a click or tap; stays until closed. */
  declare _pinned?: { node: PlacedNode; x: number; y: number };
  /** Find on map: matching nodes stay lit, the rest dim. */
  declare _find: string;
  declare _copied: boolean;
  declare _edit?: LayoutDraft;
  declare _saving: boolean;
  declare _editMessage: string;
  declare _snap: boolean;
  /** Nodes selected in Edit layout (REST ids); dragging one moves them all. */
  declare _selection: Set<string>;
  /** Edit layout: dragging the map moves the background picture. */
  declare _pictureMode: boolean;
  /** Shift-drag selection rectangle, in viewport coordinates. */
  declare _box?: { pointer: number; x0: number; y0: number; x1: number; y1: number };
  private _nodeDrag?: {
    pointer: number; id: string; x: number; y: number; start: Point; starts: Map<string, Point>; moved: boolean;
  };
  private _pictureDrag?: { pointer: number; x: number; y: number; start: Point; moved: boolean };
  private _pictureReady = (): void => this.requestUpdate();
  private _routes?: { key: string; paths: Map<string, Point[]> };
  private _openTimer?: number;
  private _pointers = new Map<number, { x: number; y: number }>();
  private _pinch?: { dist: number; k: number; wx: number; wy: number };
  /** The last pointer was a finger: no hover tooltips, a tap opens the popover. */
  private _touch = false;
  /** The Rebuild links bar for one layout: asking, running, or its outcome. */
  declare _rebuild?: { layout: string; state: "confirm" | "busy" | "done" | "error"; text?: string };
  /** Reboot from the popover: asking, sent, or refused, for one device. */
  declare _reboot?: { key: string; state: "confirm" | "busy" | "done" | "error"; text?: string };
  private _ruleDevices = new RuleDevices(() => this.requestUpdate());

  private _memo?: SceneMemo;
  private _userMoved = false;
  private _drag?: { id: number; x: number; y: number; vx: number; vy: number; moved: boolean };
  private _resize?: ResizeObserver;
  private _fittedFor = "";
  /** Scale at which the whole layout fits; zooming out stops a little below it. */
  private _fitK = 1;

  constructor() {
    super();
    this._path = [];
    this._view = { x: 0, y: 0, k: 1 };
    this._alert = "";
    this._find = "";
    this._copied = false;
    this._saving = false;
    this._snap = true;
    this._editMessage = "";
    this._selection = new Set();
    this._pictureMode = false;
  }

  /** Keys of the devices the highlighted rule is active on, set during render. */
  private _lit?: Set<string>;
  /** Ids of the nodes Find on map matches, set during render. */
  private _found?: Set<string>;

  private _nodeMatches(node: PlacedNode, needle: string): boolean {
    return node.name.toLowerCase().includes(needle) || (!!node.device && deviceMatches(node.device, needle));
  }

  private _onLocation = (): void => {
    const alert = deepLinkParams().alert;
    if (alert) this._alert = alert;
  };

  setConfig(config: TopologyConfig): void {
    this._edit = undefined;
    this._memo = undefined;
    this._config = { height: 440, show_ports: true, show_comments: true, ...config };
    this._path = config.layout ? [config.layout] : [];
    this._userMoved = false;
  }

  static getConfigForm() {
    return {
      schema: [
        ENTRY_FIELD,
        { name: "title", selector: { text: {} } },
        { name: "layout", selector: { text: {} } },
        {
          name: "height",
          selector: { number: { min: 200, max: 1400, step: 20, mode: "box", unit_of_measurement: "px" } },
        },
        {
          name: "max_height",
          selector: { number: { min: 200, max: 3000, step: 20, mode: "box", unit_of_measurement: "px" } },
        },
        { name: "show_ports", selector: { boolean: {} } },
        { name: "show_comments", selector: { boolean: {} } },
        LINK_STYLE_FIELD,
        ...PICTURE_FIELDS,
      ],
      computeLabel: labelsFrom({
        entry_id: "Controller",
        title: "Title",
        layout: "Start at layout (empty: the top layout)",
        height: "Height",
        show_ports: "Show port names on cables",
        show_comments: "Show link comments",
        link_style: "Link style",
        ...PICTURE_LABELS,
      }),
    };
  }

  getGridOptions() {
    // Height follows the content (the map's `height`); if the card is given
    // more rows, the map grows to fill them instead of leaving a gap.
    return { columns: "full", rows: "auto", min_columns: 6, min_rows: 4 };
  }

  getCardSize(): number {
    return Math.round((this._config?.height ?? 440) / 50) + 1;
  }

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("keydown", this._onKey);
    window.addEventListener("location-changed", this._onLocation);
    window.addEventListener("beforeunload", this._beforeUnload);
    this._onLocation();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener("keydown", this._onKey);
    window.removeEventListener("location-changed", this._onLocation);
    window.removeEventListener("beforeunload", this._beforeUnload);
    window.clearTimeout(this._openTimer);
    this._resize?.disconnect();
    this._resize = undefined;
  }

  // ---------------------------------------------------------------- scene

  /** The memo for the current snapshot and layout path, built on first use. */
  private _memoFor(entry: CmrEntry): SceneMemo {
    const path = this._path.join("/");
    if (this._memo?.entry !== entry || this._memo.path !== path) {
      this._memo = {
        entry,
        path,
        byKey: new Map(entry.devices.map((d) => [d.key, d])),
        devicesIn: new Map(),
        cables: new Map(),
      };
    }
    return this._memo;
  }

  private _rootLayouts(entry: CmrEntry): string[] {
    const targets = new Set(entry.nodes.map((n) => n.target_layout).filter(Boolean));
    const used = new Set(entry.nodes.map((n) => n.layout));
    const roots = entry.layouts.map((l) => l.name).filter((name) => !targets.has(name) && used.has(name));
    return roots.length ? roots : entry.layouts.map((l) => l.name).filter((name) => used.has(name));
  }

  private _currentLayout(entry: CmrEntry): string {
    if (this._edit?.entryId === entry.entry_id) return this._edit.layout;
    if (this._path.length) return this._path[this._path.length - 1];
    return this._rootLayouts(entry)[0] ?? AUTO;
  }

  /**
   * Devices on a layout, including those on its sub-layouts. Links back to a
   * parent or across to a sibling layout don't count (`layoutChildren`).
   */
  private _devicesIn(entry: CmrEntry, layout: string): CmrDevice[] {
    const memo = this._memoFor(entry);
    const cached = memo.devicesIn.get(layout);
    if (cached) return cached;
    memo.children ??= layoutChildren(entry.layouts.map((l) => l.name), entry.nodes, this._rootLayouts(entry));
    const out = new Map<string, CmrDevice>();
    for (const node of entry.nodes) {
      if (node.layout !== layout) continue;
      const device = node.device_key ? memo.byKey.get(node.device_key) : undefined;
      if (device) out.set(device.key, device);
    }
    for (const child of memo.children.get(layout) ?? []) {
      this._devicesIn(entry, child).forEach((d) => out.set(d.key, d));
    }
    const devices = [...out.values()];
    memo.devicesIn.set(layout, devices);
    return devices;
  }

  private _scene(entry: CmrEntry): Scene {
    const memo = this._memoFor(entry);
    if (!memo.scene) memo.scene = this._buildScene(entry, memo.byKey);
    return memo.scene;
  }

  private _buildScene(entry: CmrEntry, byKey: Map<string, CmrDevice>): Scene {
    const layout = this._currentLayout(entry);
    let nodes: PlacedNode[];
    let links: CmrLink[];

    if (layout === AUTO) {
      ({ nodes, links } = this._autoLayout(entry));
    } else {
      const raw = this._edit ? [...this._edit.originals.values()] : entry.nodes.filter((n) => n.layout === layout);
      const placed = raw.filter((n) => n.x != null && n.y != null);
      const maxY = placed.length ? Math.max(...placed.map((n) => n.y!)) : 0;
      const minX = placed.length ? Math.min(...placed.map((n) => n.x!)) : 0;
      let spare = 0;
      nodes = raw.map((n: CmrNode) => {
        // Nodes never placed in the layout editor have no coordinates: park them in a row below.
        const unplaced = n.x == null || n.y == null;
        const draft = this._edit?.positions.get(n.id);
        const x = draft?.x ?? (unplaced ? minX + spare * (NODE_W + 40) : n.x!);
        const y = draft?.y ?? (unplaced ? maxY + NODE_H * 2.4 : n.y!);
        if (unplaced) spare += 1;
        if (n.target_layout) {
          const devices = this._devicesIn(entry, n.target_layout);
          const online = devices.filter((d) => d.connected).length;
          const statuses = devices.map(deviceStatus);
          const status: Status = statuses.includes("offline")
            ? "offline"
            : statuses.includes("alert")
              ? "alert"
              : statuses.includes("update")
                ? "update"
                : "ok";
          const comment = entry.layouts.find((l) => l.name === n.target_layout)?.comment ?? null;
          return {
            id: n.name, restId: n.id, name: n.name, x, y, kind: "site", target: n.target_layout,
            site: { online, total: devices.length, status, comment },
          };
        }
        const device = n.device_key ? byKey.get(n.device_key) : undefined;
        return { id: n.name, restId: n.id, name: device?.identity ?? n.name, x, y, kind: device ? "device" : "unknown", device };
      });
      links = entry.links.filter((l) => l.layout === layout);
    }

    // CMR draws a layout's picture at its natural size × scale, centred on (0, 0).
    const background = layout === AUTO ? undefined : entry.layouts.find((l) => l.name === layout)?.background;
    let picture: Scene["picture"];
    if (background?.url && background.width && background.height) {
      const scale = (this._edit?.scale ?? background.scale) / 100;
      const centre = this._edit?.offset ?? { x: 0, y: 0 };
      const w = background.width * scale, h = background.height * scale;
      picture = { x: centre.x - w / 2, y: centre.y - h / 2, w, h, url: background.url };
    }
    // A repeated picture has no edges: the map is as large as its nodes.
    const framed = picture && !this._config.background_tile ? picture : undefined;

    const xs = nodes.map((n) => n.x);
    const ys = nodes.map((n) => n.y);
    const margin = PAD + (this._config.link_style === "elbow" ? 96 : 0);
    const minX = this._edit?.origin.x ?? Math.min(Math.min(...xs, 0) - NODE_W / 2 - margin, framed?.x ?? Infinity);
    const minY = this._edit?.origin.y ?? Math.min(Math.min(...ys, 0) - NODE_H / 2 - margin, framed?.y ?? Infinity);
    for (const node of nodes) {
      node.x -= minX;
      node.y -= minY;
    }
    if (picture) picture = { ...picture, x: picture.x - minX, y: picture.y - minY };
    const width = Math.max(Math.max(...nodes.map((n) => n.x), 0) + NODE_W / 2 + margin, framed ? framed.x - minX + framed.w : 0);
    const height = Math.max(Math.max(...nodes.map((n) => n.y), 0) + NODE_H / 2 + margin, framed ? framed.y - minY + framed.h : 0);
    return { layout, nodes, links, width, height, origin: { x: minX, y: minY }, picture };
  }

  /** No CMR layouts: the controller on top, every other device in a row below. */
  private _autoLayout(entry: CmrEntry): { nodes: PlacedNode[]; links: CmrLink[] } {
    const tierOf = (d: CmrDevice) => (d.controller ? 0 : 1);
    const tiers = new Map<number, CmrDevice[]>();
    for (const device of entry.devices) {
      const tier = tierOf(device);
      tiers.set(tier, [...(tiers.get(tier) ?? []), device]);
    }
    // Wrap long rows into a block about twice as wide as tall.
    const perRow = Math.max(4, Math.ceil(Math.sqrt(entry.devices.length * 2.2)));
    const nodes: PlacedNode[] = [];
    let row = 0;
    for (const tier of [...tiers.keys()].sort()) {
      const devices = tiers.get(tier)!.sort((a, b) => a.identity.localeCompare(b.identity));
      for (let start = 0; start < devices.length; start += perRow, row += 1) {
        const line = devices.slice(start, start + perRow);
        const offset = ((Math.min(perRow, entry.devices.length) - line.length) * (NODE_W + 48)) / 2;
        line.forEach((device, i) =>
          nodes.push({
            id: device.key, name: device.identity, kind: "device", device,
            x: offset + i * (NODE_W + 48), y: row * (NODE_H + 90),
          }),
        );
      }
    }
    const controller = entry.devices.find((d) => d.controller);
    const links: CmrLink[] = controller
      ? entry.devices
          .filter((d) => !d.controller)
          .map((d) => ({ id: d.key, layout: AUTO, node1: controller.key, node2: d.key, comment: null, ports: [] }))
      : [];
    return { nodes, links };
  }

  // ------------------------------------------------------------ viewport

  protected willUpdate(changed: PropertyValues): void {
    super.willUpdate(changed);
    if (this._edit && this._entry && this._edit.entryId !== this._entry.entry_id) {
      this._edit = undefined;
      this._nodeDrag = undefined;
      this._memo = undefined;
    }
    if (changed.has("_entry")) this._ruleDevices.invalidate();
  }

  protected updated(): void {
    const viewport = this.renderRoot.querySelector<HTMLElement>(".viewport");
    if (viewport && !this._resize) {
      this._resize = new ResizeObserver(() => {
        this._sizeToLayout();
        if (!this._userMoved) this._fit();
      });
      this._resize.observe(viewport);
    }
    this._sizeToLayout();
    const key = `${this._entry?.entry_id}|${this._path.join("/")}|${this._entry ? this._scene(this._entry).nodes.length : 0}`;
    if (this._entry && !this._edit && key !== this._fittedFor) {
      this._fittedFor = key;
      this._userMoved = false;
      this._fit();
    }
  }

  /**
   * Grow the map to the height the layout needs at the card's width, so a
   * large layout isn't squeezed into a letterbox. Never below `height`,
   * never above `max_height`.
   */
  private _sizeToLayout(): void {
    if (this._edit) return;
    const viewport = this.renderRoot.querySelector<HTMLElement>(".viewport");
    if (!viewport || !this._entry) return;
    const { width, height } = this._scene(this._entry);
    const vw = viewport.clientWidth;
    if (!vw || !width) return;
    // On a phone the configured height would fill the screen: 240 px to 60 % of it.
    const phone = vw < 600;
    const min = phone ? 240 : (this._config?.height ?? 440);
    const max = phone
      ? Math.max(min, Math.round(window.innerHeight * 0.6))
      : Math.max(min, this._config?.max_height ?? Math.round(window.innerHeight * 0.85));
    const wanted = Math.round(Math.min(max, Math.max(min, (vw * height) / width)));
    if (this._autoHeight === undefined || Math.abs(wanted - this._autoHeight) > 4) this._autoHeight = wanted;
  }

  private _fit(): void {
    const viewport = this.renderRoot.querySelector<HTMLElement>(".viewport");
    if (!viewport || !this._entry) return;
    const { width, height } = this._scene(this._entry);
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    if (!vw || !vh) return;
    const fitAll = Math.min(vw / width, vh / height, 1.2);
    // On a phone a wide layout fitted whole is unreadable: show it as tall as
    // the map allows, at most at full-card size, from its left edge, and pan.
    const k = vw < 600 ? Math.max(fitAll, Math.min(vh / height, NAMES_BELOW)) : fitAll;
    this._fitK = k;
    const next = { k, x: width * k > vw ? 0 : (vw - width * k) / 2, y: (vh - height * k) / 2 };
    if (Math.abs(next.k - this._view.k) > 0.001 || Math.abs(next.x - this._view.x) > 0.5 || Math.abs(next.y - this._view.y) > 0.5) {
      this._view = next;
    }
  }

  private _onWheel(ev: WheelEvent): void {
    // Plain wheel scrolls the dashboard; pinch (ctrl+wheel) or cmd+wheel zooms.
    if (!ev.ctrlKey && !ev.metaKey) return;
    ev.preventDefault();
    if (this._nodeDrag) return;
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    this._zoomAt(ev.clientX - rect.left, ev.clientY - rect.top, Math.exp(-ev.deltaY * 0.0018));
  }

  /** Scale the view by `factor`, keeping the viewport point (px, py) fixed. */
  private _zoomAt(px: number, py: number, factor: number): void {
    const { x, y, k } = this._view;
    const nk = Math.min(4, Math.max(this._minK(), k * factor));
    this._view = { k: nk, x: px - ((px - x) * nk) / k, y: py - ((py - y) * nk) / k };
    this._userMoved = true;
    this._clearHover();
    this._pinned = undefined;
  }

  private _minK(): number {
    return Math.min(0.25, this._fitK * 0.8);
  }

  /** Show these nodes as large as fits (Find on map, Zoom to problems). */
  private _zoomTo(nodes: PlacedNode[]): void {
    const viewport = this.renderRoot.querySelector<HTMLElement>(".viewport");
    if (!viewport || !nodes.length) return;
    const margin = 40;
    const x0 = Math.min(...nodes.map((n) => n.x)) - NODE_W / 2 - margin;
    const x1 = Math.max(...nodes.map((n) => n.x)) + NODE_W / 2 + margin;
    const y0 = Math.min(...nodes.map((n) => n.y)) - NODE_H / 2 - margin;
    const y1 = Math.max(...nodes.map((n) => n.y)) + NODE_H / 2 + margin;
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    const k = Math.max(this._minK(), Math.min(vw / (x1 - x0), vh / (y1 - y0), 1.2));
    this._view = { k, x: vw / 2 - ((x0 + x1) / 2) * k, y: vh / 2 - ((y0 + y1) / 2) * k };
    this._userMoved = true;
    this._clearHover();
    this._pinned = undefined;
  }

  /** Point (px, py) in viewport coordinates of a pointer event. */
  private _local(ev: PointerEvent): { x: number; y: number } {
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  }

  private _onPointerDown(ev: PointerEvent): void {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    this._touch = ev.pointerType === "touch";
    // The popover is a control of its own; elsewhere a press closes it.
    if ((ev.target as HTMLElement).closest(".tooltip.pinned, .controls, .find")) return;
    this._clearHover();
    this._pointers.set(ev.pointerId, this._local(ev));
    if (this._pointers.size === 2) {
      this._nodeDrag = undefined;
      // Two fingers: pinch around the point between them.
      const [a, b] = [...this._pointers.values()];
      const { x, y, k } = this._view;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      this._pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, k, wx: (mid.x - x) / k, wy: (mid.y - y) / k };
      if (this._drag) this._drag.moved = true; // no click at the end of a pinch
      (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
      return;
    }
    const nodeEl = (ev.target as HTMLElement).closest<HTMLElement>("[data-node-id]");
    const nodeId = nodeEl?.dataset.nodeId;
    if (this._edit && nodeId) {
      if (this._saving || !this._canEdit(this._entry!, this._scene(this._entry!))) return;
      const start = this._edit.positions.get(nodeId);
      if (!start) return;
      // Shift (or Ctrl/Cmd) adds or removes a node; a plain press on an
      // unselected node selects it alone. Dragging moves the whole selection.
      let selection = this._selection;
      if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
        selection = new Set(selection);
        if (selection.has(nodeId)) selection.delete(nodeId);
        else selection.add(nodeId);
        this._selection = selection;
        if (!selection.has(nodeId)) return;
      } else if (!selection.has(nodeId)) {
        this._selection = selection = new Set([nodeId]);
      }
      const starts = new Map<string, Point>();
      for (const id of selection) {
        const p = this._edit.positions.get(id);
        if (p) starts.set(id, p);
      }
      this._nodeDrag = { pointer: ev.pointerId, id: nodeId, x: ev.clientX, y: ev.clientY, start, starts, moved: false };
      nodeEl?.focus({ preventScroll: true });
      (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
      return;
    }
    if (this._edit && !this._saving && !(ev.target as HTMLElement).closest(".node")) {
      if (this._pictureMode && this._scene(this._entry!).picture) {
        this._pictureDrag = { pointer: ev.pointerId, x: ev.clientX, y: ev.clientY, start: this._edit.offset, moved: false };
        (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
        return;
      }
      if (ev.shiftKey) {
        const p = this._local(ev);
        this._box = { pointer: ev.pointerId, x0: p.x, y0: p.y, x1: p.x, y1: p.y };
        (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
        return;
      }
    }
    this._drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, vx: this._view.x, vy: this._view.y, moved: false };
  }

  private _onPointerMove(ev: PointerEvent): void {
    if (ev.pointerType === "mouse") this._touch = false;
    if (this._pointers.has(ev.pointerId)) this._pointers.set(ev.pointerId, this._local(ev));
    const pinch = this._pinch;
    if (pinch && this._pointers.size >= 2) {
      const [a, b] = [...this._pointers.values()];
      const k = Math.min(4, Math.max(this._minK(), (pinch.k * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.dist));
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      // The world point first under the fingers stays under them.
      this._view = { k, x: mid.x - pinch.wx * k, y: mid.y - pinch.wy * k };
      this._userMoved = true;
      this._pinned = undefined;
      return;
    }
    const move = this._nodeDrag;
    if (move && this._edit && move.pointer === ev.pointerId && !this._saving) {
      const dx = ev.clientX - move.x, dy = ev.clientY - move.y;
      if (!move.moved && Math.hypot(dx, dy) < 4) return;
      move.moved = true;
      // The node under the pointer snaps to the grid; the others keep their distance to it.
      const grid = this._snap ? SNAP : 1;
      const x = Math.round((move.start.x + dx / this._view.k) / grid) * grid;
      const y = Math.round((move.start.y + dy / this._view.k) / grid) * grid;
      this._edit.moveBy(move.starts, x - move.start.x, y - move.start.y);
      this._draftChanged();
      return;
    }
    const picture = this._pictureDrag;
    if (picture && this._edit && picture.pointer === ev.pointerId && !this._saving) {
      const dx = ev.clientX - picture.x, dy = ev.clientY - picture.y;
      if (!picture.moved && Math.hypot(dx, dy) < 4) return;
      picture.moved = true;
      this._edit.moveOffset(picture.start.x + dx / this._view.k, picture.start.y + dy / this._view.k, this._snap ? SNAP : 1);
      this._draftChanged();
      return;
    }
    if (this._box?.pointer === ev.pointerId) {
      const p = this._local(ev);
      this._box = { ...this._box, x1: p.x, y1: p.y };
      return;
    }
    const drag = this._drag;
    if (!drag || drag.id !== ev.pointerId) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
    drag.moved = true;
    this._userMoved = true;
    this._hover = undefined;
    this._pinned = undefined;
    this._view = { ...this._view, x: drag.vx + dx, y: drag.vy + dy };
  }

  private _onPointerUp(ev: PointerEvent): void {
    this._pointers.delete(ev.pointerId);
    if (this._nodeDrag?.pointer === ev.pointerId) {
      if (ev.type === "pointercancel" && this._nodeDrag.moved && this._edit) {
        this._edit.moveBy(this._nodeDrag.starts, 0, 0);
        this._draftChanged();
      }
      this._nodeDrag = undefined;
      return;
    }
    if (this._pictureDrag?.pointer === ev.pointerId) {
      if (ev.type === "pointercancel" && this._pictureDrag.moved && this._edit) {
        this._edit.moveOffset(this._pictureDrag.start.x, this._pictureDrag.start.y);
        this._draftChanged();
      }
      this._pictureDrag = undefined;
      return;
    }
    const box = this._box;
    if (box?.pointer === ev.pointerId) {
      this._box = undefined;
      if (ev.type !== "pointerup" || !this._entry) return;
      // Nodes whose centre is inside the rectangle join the selection.
      const { x, y, k } = this._view;
      const [x0, x1] = [Math.min(box.x0, box.x1), Math.max(box.x0, box.x1)];
      const [y0, y1] = [Math.min(box.y0, box.y1), Math.max(box.y0, box.y1)];
      const inside = this._scene(this._entry).nodes.filter((n) => {
        const sx = x + n.x * k, sy = y + n.y * k;
        return n.restId && sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1;
      });
      this._selection = new Set([...this._selection, ...inside.map((n) => n.restId!)]);
      return;
    }
    if (this._pinch) {
      if (this._pointers.size < 2) {
        this._pinch = undefined;
        // The finger still down pans on from where it is now.
        const [rest] = [...this._pointers.entries()];
        const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
        this._drag = rest
          ? { id: rest[0], x: rest[1].x + rect.left, y: rest[1].y + rect.top, vx: this._view.x, vy: this._view.y, moved: true }
          : undefined;
      }
      return;
    }
    if (this._drag?.moved && ev.type === "pointerup") {
      // Swallow the click that ends a drag (a cancelled pointer fires no click).
      ev.currentTarget?.addEventListener("click", (e) => e.stopPropagation(), { capture: true, once: true });
    } else if (!this._drag?.moved && ev.type === "pointerup" && !(ev.target as HTMLElement).closest(".node, .tooltip.pinned, .controls, .find")) {
      this._pinned = undefined; // a tap on the empty map closes the popover
      if (this._edit && this._selection.size) this._selection = new Set(); // and clears the selection
    }
    this._drag = undefined;
  }

  private _zoom(factor: number): void {
    const viewport = this.renderRoot.querySelector<HTMLElement>(".viewport");
    if (viewport) this._zoomAt(viewport.clientWidth / 2, viewport.clientHeight / 2, factor);
  }

  /** Double-click: zoom in on that spot (the fit button shows everything again). */
  private _onDoubleClick(ev: MouseEvent): void {
    if (this._edit && (ev.target as HTMLElement).closest(".node")) return;
    window.clearTimeout(this._openTimer); // a double-click on a node zooms, it doesn't open it
    if ((ev.target as HTMLElement).closest(".controls, .tooltip.pinned, .find")) return;
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    this._zoomAt(ev.clientX - rect.left, ev.clientY - rect.top, 2);
  }

  private _resetView(): void {
    this._userMoved = false;
    this._fit();
  }

  // ------------------------------------------------------------- actions

  /** A click on a node acts after CLICK_DELAY, unless a double-click (zoom) follows. */
  private _click(node: PlacedNode, ev: MouseEvent): void {
    ev.stopPropagation();
    if (this._edit) return;
    window.clearTimeout(this._openTimer);
    this._openTimer = window.setTimeout(() => this._open(node), CLICK_DELAY);
  }

  private _open(node: PlacedNode): void {
    if (this._edit) return;
    if (node.kind === "site" && node.target) {
      this._path = [...(this._path.length ? this._path : [this._currentLayout(this._entry!)]), node.target];
      this._hover = undefined;
      this._pinned = undefined;
    } else if (node.device) {
      this._pinned = { node, ...this._placeBeside(node, 56) };
      this._hover = undefined;
      this._copied = false;
    }
  }

  private _goTo(index: number): void {
    if (!this._leaveEdit()) return;
    this._path = this._path.slice(0, index + 1);
    this._hover = undefined;
  }

  private _selectRoot(layout: string): void {
    if (!this._leaveEdit()) return;
    this._path = [layout];
    this._hover = undefined;
  }

  private _onKey = (ev: KeyboardEvent): void => {
    if (ev.key !== "Escape") return;
    this._clearHover();
    this._pinned = undefined;
    if (this._edit) {
      this._selection = new Set();
      this._pictureMode = false;
    }
  };

  private _clearHover = (): void => {
    this._hover = undefined;
    this._hoverLink = undefined;
  };

  private _onNodeKey(ev: KeyboardEvent, node: PlacedNode): void {
    if (this._edit && node.restId) {
      const moves: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      const delta = moves[ev.key];
      if (delta) {
        ev.preventDefault(); ev.stopPropagation();
        if (this._saving || !this._canEdit(this._entry!, this._scene(this._entry!))) return;
        const step = (this._snap ? SNAP : 1) * (ev.shiftKey ? 5 : 1);
        if (this._selection.has(node.restId) && this._selection.size > 1) {
          // The focused node is one of several selected: they move together.
          const starts = new Map<string, Point>();
          for (const id of this._selection) {
            const p = this._edit.positions.get(id);
            if (p) starts.set(id, p);
          }
          this._edit.moveBy(starts, delta[0] * step, delta[1] * step);
        } else {
          const p = this._edit.positions.get(node.restId)!;
          this._edit.move(node.restId, p.x + delta[0] * step, p.y + delta[1] * step, this._snap ? SNAP : 1);
        }
        this._draftChanged();
      }
      return;
    }
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      this._open(node);
    }
  }

  private _showHover(node: PlacedNode, ev: Event): void {
    // A finger has no hover: a tap opens the popover instead.
    if (this._edit || this._drag?.moved || this._touch || this._pinned) return;
    if (!this.renderRoot.querySelector(".viewport")) return;
    this._hover = { node, ...this._placeBeside(node) };
    ev.stopPropagation();
  }

  /** Where a card about `node` goes: beside it, inside the viewport (`extra`: the popover's actions). */
  private _placeBeside(node: PlacedNode, extra = 0): { x: number; y: number } {
    const viewport = this.renderRoot.querySelector<HTMLElement>(".viewport")!;
    const { x, y, k } = this._view;
    // Beside the node (the map is wider than tall), kept inside the viewport.
    const width = 300;
    const product = node.device?.product;
    const links = node.device ? Math.min(9, usedPorts(this._entry!, node.device, this._memoFor(this._entry!).byKey).length) : 0;
    const height = (product?.image_large ? 340 : 230) + (product?.ports ? 70 : 0) + links * 18 + extra;
    const right = (node.x + NODE_W / 2) * k + x + 12;
    const left = (node.x - NODE_W / 2) * k + x - 12 - width;
    const fitsRight = right + width <= viewport.clientWidth - 8;
    const top = (node.y * k + y) - height / 2;
    return {
      x: Math.max(8, fitsRight || left < 8 ? Math.min(right, viewport.clientWidth - width - 8) : left),
      y: Math.max(8, Math.min(top, viewport.clientHeight - height - 8)),
    };
  }

  // -------------------------------------------------------------- render

  protected render(): TemplateResult {
    const entry = this._entry;
    const height = this._config?.height ?? 440;
    if (!entry) return this.renderWaiting(`height:${height}px`);
    const scene = this._scene(entry);
    this._prepareRoutes(scene);
    const roots = this._rootLayouts(entry);
    const crumbs = this._path.length ? this._path : [scene.layout];
    const nodeById = new Map(scene.nodes.map((n) => [n.id, n]));
    const links = scene.links
      .map((link) => this._linkInfo(link, nodeById))
      .filter((info): info is LinkInfo => info !== undefined);
    const legendKinds = LEGEND_KINDS.filter((kind) => links.some((l) => l.kind === kind));
    const { x, y, k } = this._view;
    const layoutInfo = entry.layouts.find((l) => l.name === scene.layout);
    // Highlight from "Show on map": where the rule's state alert is active stays lit, the rest dims.
    const rule = this._alert ? entry.alerts.find((r) => r.id === this._alert) : undefined;
    const ruleState = rule ? (rule.devices_on > 0 ? this._ruleDevices.get(this.hass, entry.entry_id, rule.id) : []) : undefined;
    this._lit = Array.isArray(ruleState) ? new Set(ruleState) : undefined;
    const needle = this._find.trim().toLowerCase();
    const found = needle ? scene.nodes.filter((node) => this._nodeMatches(node, needle)) : [];
    this._found = needle ? new Set(found.map((node) => node.id)) : undefined;
    const problems = scene.nodes.filter((node) =>
      node.device ? deviceStatus(node.device) !== "ok" : node.site ? node.site.status !== "ok" : false,
    );
    const lod = this._edit ? "lod-full editing" : k < DOTS_BELOW ? "lod-dot" : k < NAMES_BELOW ? "lod-text" : "lod-full";
    const picture = scene.picture;
    const src = picture ? pictureSrc(this.hass, picture.url, this._pictureReady) : undefined;
    const opacity = Math.min(100, Math.max(0, this._config.background_opacity ?? 50)) / 100;
    const tiled = !!this._config.background_tile;
    const box = this._box;
    // The dots belong to the map: they pan and zoom with it, on the snap grid around CMR's origin.
    const dotGap = SNAP * 2 ** Math.max(0, Math.ceil(Math.log2(MIN_DOT_GAP / (SNAP * k)))) * k;
    const dotX = x - scene.origin.x * k - dotGap / 2, dotY = y - scene.origin.y * k - dotGap / 2;

    return html`
      <ha-card>
        <div class="card-header">
          <ha-icon icon="mdi:sitemap-outline"></ha-icon>
          <div class="crumbs">
            ${this._config.title ? html`<span class="title">${this._config.title}</span>` : nothing}
            ${crumbs.map(
              (name, i) => html`
                ${i ? html`<ha-icon class="sep" icon="mdi:chevron-right"></ha-icon>` : nothing}
                <button class="crumb ${i === crumbs.length - 1 ? "current" : ""}" @click=${() => this._goTo(i)}>
                  ${name === AUTO ? "All devices" : name}
                </button>
              `,
            )}
          </div>
          <div class="spacer"></div>
          ${!this._edit && this._canEdit(entry, scene)
            ? html`<button class="tool edit-tool" @click=${this._startEdit}><ha-icon icon="mdi:pencil-outline"></ha-icon> Edit layout</button>` : nothing}
          ${!this._edit && this._canRebuild(entry, scene)
            ? html`<button class="tool" title="Rebuild links from detected ports" aria-label="Rebuild links"
                @click=${() => (this._rebuild = { layout: scene.layout, state: "confirm" })}>
                <ha-icon icon="mdi:cable-data"></ha-icon></button>`
            : nothing}
          ${roots.length > 1
            ? html`<div class="roots">
                ${roots.map(
                  (name) => html`<button class="pill ${crumbs[0] === name ? "on" : ""}" @click=${() => this._selectRoot(name)}>${name}</button>`,
                )}
              </div>`
            : nothing}
        </div>
        ${layoutInfo?.comment ? html`<div class="subtitle">${layoutInfo.comment}</div>` : nothing}
        ${layoutInfo?.background?.error
          ? html`<div class="subtitle">Background picture ${layoutInfo.background.file}: ${layoutInfo.background.error}</div>`
          : nothing}
        ${this._edit ? this._renderEdit(entry, scene) : this._editMessage ? html`<div class="subtitle" role="status">${this._editMessage}</div>` : nothing}
        ${rule
          ? html`<div class="hl">
              <ha-icon icon="mdi:bell-alert-outline"></ha-icon>
              <span>${Array.isArray(ruleState)
                ? `${ruleState.length} device${ruleState.length === 1 ? "" : "s"} where "${rule.name}" is active`
                : ruleState === "loading"
                  ? `Finding the devices where "${rule.name}" is active…`
                  : `The devices where "${rule.name}" is active can't be listed (console access)`}</span>
              <span class="spacer"></span>
              <button class="hl-close" title="Show every device" @click=${() => (this._alert = "")}><ha-icon icon="mdi:close"></ha-icon></button>
            </div>`
          : nothing}
        ${this._rebuild?.layout === scene.layout ? this._renderRebuild(this._rebuild) : nothing}
        ${this.renderStale(entry)}
        <div
          class="viewport ${this._edit && this._pictureMode ? "picture-mode" : ""}"
          style="min-height:${this._autoHeight ?? height}px;background-size:${dotGap}px ${dotGap}px;background-position:${dotX}px ${dotY}px"
          @wheel=${this._onWheel}
          @pointerdown=${this._onPointerDown}
          @pointermove=${this._onPointerMove}
          @pointerup=${this._onPointerUp}
          @pointercancel=${this._onPointerUp}
          @dblclick=${this._onDoubleClick}
          @mouseleave=${this._clearHover}
        >
          ${picture && src && tiled
            ? html`<div class="picture tiled" style="opacity:${opacity};background-image:url(${src});background-size:${picture.w * k}px ${picture.h * k}px;background-position:${x + picture.x * k}px ${y + picture.y * k}px"></div>`
            : nothing}
          <div
            class="world ${lod}"
            style="width:${scene.width}px;height:${scene.height}px;transform:translate(${x}px,${y}px) scale(${k});--inv:${1 / k}"
          >
            ${picture && src && !tiled
              ? html`<img class="picture" src=${src} alt="" draggable="false"
                  style="left:${picture.x}px;top:${picture.y}px;width:${picture.w}px;height:${picture.h}px;opacity:${opacity}" />`
              : nothing}
            ${picture && this._edit && this._pictureMode
              ? html`<div class="picture-frame" style="left:${picture.x}px;top:${picture.y}px;width:${picture.w}px;height:${picture.h}px"></div>`
              : nothing}
            <svg class="wires" width=${scene.width} height=${scene.height}>
              ${links.map((info) => this._renderLink(info))}
            </svg>
            ${this._config.show_ports ? this._config.link_style === "elbow"
              ? this._renderElbowPorts(links) : links.map((info) => this._renderPorts(info)) : nothing}
            ${this._config.show_comments ? links.map((info) => this._renderComment(info)) : nothing}
            ${scene.nodes.map((node) => this._renderNode(node))}
          </div>
          ${box
            ? html`<div class="select-box" style="left:${Math.min(box.x0, box.x1)}px;top:${Math.min(box.y0, box.y1)}px;width:${Math.abs(box.x1 - box.x0)}px;height:${Math.abs(box.y1 - box.y0)}px"></div>`
            : nothing}
          ${scene.nodes.length
            ? nothing
            : html`<div class="nothing">${scene.layout === AUTO ? "No devices on the controller yet." : "This layout has no nodes yet."}</div>`}
          ${this._pinned ? this._renderTooltip(this._pinned, true) : nothing}
          ${this._hover && !this._pinned ? this._renderTooltip(this._hover) : nothing}
          ${this._hoverLink && !this._hover && !this._pinned ? this._renderLinkTooltip(this._hoverLink) : nothing}
          ${scene.nodes.length > 1
            ? html`<div class="find">
                <ha-icon icon="mdi:magnify"></ha-icon>
                <input type="search" placeholder="Find on map" aria-label="Find on map" .value=${this._find}
                  @input=${(e: Event) => (this._find = (e.target as HTMLInputElement).value)}
                  @keydown=${(e: KeyboardEvent) => {
                    if (e.key === "Enter") this._zoomTo(found);
                    if (e.key === "Escape") this._find = "";
                  }} />
                ${needle ? html`<span class="hits">${found.length}</span>` : nothing}
              </div>`
            : nothing}
          <div class="controls">
            <button title="Zoom in (or double-click the map)" @click=${() => this._zoom(1.6)}><ha-icon icon="mdi:plus"></ha-icon></button>
            <button title="Zoom out" @click=${() => this._zoom(1 / 1.6)}><ha-icon icon="mdi:minus"></ha-icon></button>
            <button title="Show the whole map" @click=${this._resetView}><ha-icon icon="mdi:fit-to-screen-outline"></ha-icon></button>
            ${problems.length
              ? html`<button class="problems" title="Zoom to what needs attention (${problems.length})" @click=${() => this._zoomTo(problems)}>
                  <ha-icon icon="mdi:alert-circle-outline"></ha-icon></button>`
              : nothing}
          </div>
          <div class="legend">
            ${(["ok", "update", "alert", "offline"] as Status[]).map(
              (s) => html`<span class="status-${s}"><i class="dot"></i>${STATUS_LABEL[s]}</span>`,
            )}
            ${legendKinds.map(
              (kind) => html`<span><i class="wire-sample k-${kind}"></i>${KIND_LABEL[kind]}</span>`,
            )}
            ${links.some((l) => l.poe) ? html`<span><i class="poe-sample"></i>PoE power</span>` : nothing}
          </div>
        </div>
      </ha-card>
    `;
  }

  private _prepareRoutes(scene: Scene): void {
    if (this._config.link_style !== "elbow") return;
    const key = JSON.stringify([scene.nodes.map(n => [n.id, n.x, n.y]), scene.links.map(l => [l.id, l.node1, l.node2])]);
    if (this._routes?.key === key) return;
    const router = new OrthogonalRouter(scene.nodes, NODE_W, NODE_H);
    this._routes = { key, paths: router.routeAll(scene.links) };
  }

  private _route(info: LinkInfo): Point[] {
    return (this._config.link_style === "elbow" ? this._routes?.paths.get(info.link.id) : undefined) ?? [info.a, info.b];
  }

  private _canEdit(entry: CmrEntry, scene: Scene): boolean {
    return entry.available && entry.actions && !!this.hass.user?.is_admin && scene.layout !== AUTO
      && scene.nodes.length > 0 && entry.nodes.filter(n => n.layout === scene.layout).every(n => !!n.revision);
  }

  private _startEdit(): void {
    const entry = this._entry!;
    const scene = this._scene(entry);
    if (!this._canEdit(entry, scene)) return;
    window.clearTimeout(this._openTimer);
    this._clearHover(); this._pinned = undefined; this._rebuild = undefined;
    const background = entry.layouts.find((l) => l.name === scene.layout)?.background;
    this._edit = new LayoutDraft(entry.entry_id, scene.layout, scene.origin, entry.nodes, scene.nodes,
      background?.url ? background.scale : undefined);
    this._selection = new Set();
    this._pictureMode = false;
    this._userMoved = true;
    this._editMessage = "";
    this._draftChanged();
  }

  private _draftChanged(): void {
    this._memo = undefined;
    this.requestUpdate();
  }

  private _cancelEdit(): void {
    if (this._saving) return;
    this._edit = undefined; this._nodeDrag = undefined; this._pictureDrag = undefined;
    this._selection = new Set(); this._pictureMode = false;
    this._editMessage = "";
    this._draftChanged();
    void this.updateComplete.then(() => this._fit());
  }

  private _leaveEdit(): boolean {
    if (this._saving) return false;
    if (this._edit && this._pendingChanges(this._edit)) {
      this._editMessage = "Save or cancel your changes before opening another layout.";
      return false;
    }
    this._edit = undefined; this._memo = undefined;
    return true;
  }

  private _beforeUnload = (ev: BeforeUnloadEvent): void => {
    if (this._saving || (this._edit && this._pendingChanges(this._edit))) { ev.preventDefault(); ev.returnValue = ""; }
  };

  /** Changed nodes, plus one for a changed picture scale. */
  private _pendingChanges(draft: LayoutDraft): number {
    return draft.changes().length + (draft.scaleChange() !== undefined ? 1 : 0);
  }

  private async _saveEdit(): Promise<void> {
    const draft = this._edit;
    if (!draft || this._saving || !this._canEdit(this._entry!, this._scene(this._entry!))) return;
    const nodes = draft.changes();
    const scale = draft.scaleChange();
    if (!nodes.length && scale === undefined) return;
    if (nodes.length > 500) { this._editMessage = "Save at most 500 changed nodes at a time."; return; }
    this._saving = true; this._editMessage = ""; this._nodeDrag = undefined; this._pictureDrag = undefined;
    try {
      const result = await this.hass.connection.sendMessagePromise<MoveResult>({
        type: "cmr/move_nodes", entry_id: draft.entryId, layout: draft.layout, nodes,
        ...(scale !== undefined ? { scale } : {}),
      });
      if (this._edit !== draft) return;
      draft.acknowledge(result.saved);
      if (result.scale !== undefined) draft.acknowledgeScale(result.scale);
      const problems = result.failed.map(f => `${draft.originals.get(f.id)?.name ?? f.id}: ${f.message}`);
      if (result.scale_error) problems.push(`Picture scale: ${result.scale_error}`);
      if (problems.length) {
        this._editMessage = `${result.saved.length} saved; ${problems.length} failed. ${problems.join("; ")}`;
      } else {
        const offset = draft.offset;
        this._edit = undefined;
        this._memo = undefined;
        this._selection = new Set();
        this._pictureMode = false;
        // Keep the map where it was on screen: the scene's origin changed, and
        // a moved picture is back at CMR's centre with the nodes moved instead.
        const origin = this._scene(this._entry!).origin;
        this._view = { ...this._view, x: this._view.x + (origin.x - draft.origin.x + offset.x) * this._view.k,
          y: this._view.y + (origin.y - draft.origin.y + offset.y) * this._view.k };
        const saved = [
          result.saved.length ? `${result.saved.length} node position${result.saved.length === 1 ? "" : "s"}` : "",
          result.scale !== undefined ? "the picture scale" : "",
        ].filter(Boolean).join(" and ");
        this._editMessage = `Saved ${saved} to CMR.`;
      }
      this._draftChanged();
    } catch (err) {
      if (this._edit === draft) this._editMessage = (err as { message?: string })?.message ?? String(err);
    } finally {
      this._saving = false;
    }
  }

  private _selectAll(): void {
    this._selection = new Set([...(this._edit?.positions.keys() ?? [])]);
  }

  private _renderEdit(entry: CmrEntry, scene: Scene): TemplateResult {
    const draft = this._edit!;
    const count = this._pendingChanges(draft);
    const selected = this._selection.size;
    const background = entry.layouts.find((l) => l.name === scene.layout)?.background;
    return html`<div class="edit-bar">
      <div class="edit-controls">
        <span><b>Edit layout</b> · ${count} changed${selected ? html` · ${selected} selected` : nothing}</span>
        <label><input type="checkbox" .checked=${this._snap} ?disabled=${this._saving}
          @change=${(e: Event) => { this._snap = (e.target as HTMLInputElement).checked; }} /> Snap to grid</label>
        <button class="pill" ?disabled=${this._saving} @click=${this._selectAll}>Select all</button>
        ${selected ? html`<button class="pill" ?disabled=${this._saving} @click=${() => (this._selection = new Set())}>Clear selection</button>` : nothing}
        ${background
          ? html`<button class="pill ${this._pictureMode ? "on" : ""}" ?disabled=${this._saving || !scene.picture}
                aria-pressed=${this._pictureMode ? "true" : "false"} @click=${() => (this._pictureMode = !this._pictureMode)}>
                <ha-icon icon="mdi:image-move"></ha-icon> Move picture</button>
              <label>Picture scale <input class="scale" type="number" min="10" max="1000" step="1" ?disabled=${this._saving || !scene.picture}
                .value=${String(draft.scale ?? background.scale)}
                @change=${(e: Event) => { draft.setScale(Number((e.target as HTMLInputElement).value)); this._draftChanged(); }} /> %</label>`
          : nothing}
        <span class="spacer"></span>
        <button class="pill" ?disabled=${this._saving} @click=${this._cancelEdit}>Cancel</button>
        <button class="pill on" ?disabled=${this._saving || !count || !this._canEdit(entry, scene)} @click=${this._saveEdit}>
          ${this._saving ? "Saving…" : "Save to CMR"}</button>
      </div>
      <div class="edit-hint">
        Drag nodes or use arrow keys when focused. Shift-click or Shift-drag selects several, and they move together.
        ${background ? html`<br />Move picture drags the background; saving moves the nodes instead, so CMR keeps the picture centred and shows the same map.` : nothing}
        Changes apply to CMR when saved.
      </div>
      ${background && !scene.picture
        ? html`<div role="status">${background.error ? `Background picture ${background.file}: ${background.error}` : `Reading the background picture ${background.file}…`}</div>`
        : nothing}
      ${!this._canEdit(entry, scene) ? html`<div role="status">Saving is unavailable. Check the connection and your action permissions.</div>` : nothing}
      ${this._editMessage ? html`<div class="edit-message" role="status">${this._editMessage}</div>` : nothing}
    </div>`;
  }

  /** Rebuild links needs actions, an administrator and two devices on a real layout. */
  private _canRebuild(entry: CmrEntry, scene: Scene): boolean {
    return entry.actions && !!this.hass.user?.is_admin && scene.layout !== AUTO
      && scene.nodes.filter((n) => n.kind === "device").length > 1;
  }

  private _renderRebuild(bar: NonNullable<CmrTopologyCard["_rebuild"]>): TemplateResult {
    const close = html`<button class="hl-close" title="Close" @click=${() => (this._rebuild = undefined)}>
      <ha-icon icon="mdi:close"></ha-icon></button>`;
    if (bar.state === "confirm") {
      return html`<div class="hl rebuild">
        <ha-icon icon="mdi:cable-data"></ha-icon>
        <span>Create the links of <b>${bar.layout}</b> from the ports the controller detected between its devices?</span>
        <span class="spacer"></span>
        <button class="pill on" @click=${() => this._rebuildLinks(bar.layout)}>Rebuild links</button>
        ${close}
      </div>`;
    }
    return html`<div class="hl rebuild ${bar.state}">
      <ha-icon icon=${bar.state === "error" ? "mdi:alert-circle-outline" : "mdi:cable-data"}></ha-icon>
      <span>${bar.state === "busy" ? `Rebuilding the links of ${bar.layout}…` : bar.text}</span>
      <span class="spacer"></span>
      ${bar.state === "busy" ? nothing : close}
    </div>`;
  }

  private async _rebuildLinks(layout: string): Promise<void> {
    this._rebuild = { layout, state: "busy" };
    try {
      await this.hass.connection.sendMessagePromise({ type: "cmr/rebuild_links", entry_id: this._entry!.entry_id, layout });
      this._rebuild = {
        layout, state: "done",
        text: "Links rebuilt. Connections the controller can't see (a VPN, a switch it doesn't manage) stay yours to draw.",
      };
    } catch (err) {
      this._rebuild = { layout, state: "error", text: (err as { message?: string })?.message ?? String(err) };
    }
  }

  private _linkState(a?: PlacedNode, b?: PlacedNode): "up" | "down" | "unknown" {
    const ok = (n?: PlacedNode) =>
      n?.kind === "device" ? n.device!.connected : n?.kind === "site" ? n.site!.online > 0 : undefined;
    const sa = ok(a);
    const sb = ok(b);
    if (sa === false || sb === false) return "down";
    if (sa === undefined || sb === undefined) return "unknown";
    return "up";
  }

  private _linkInfo(link: CmrLink, nodes: Map<string, PlacedNode>): LinkInfo | undefined {
    const a = nodes.get(link.node1);
    const b = nodes.get(link.node2);
    if (!a || !b) return undefined;
    let ports: PortPair[] = link.ports;
    let endNames: [string, string] = [a.name, b.name];
    let siteLink = false;
    let via: Cable | undefined;
    if (!ports.length && a.kind === "site" && b.kind === "site") {
      // A link between two layouts: use the device cable that joins them.
      siteLink = true;
      via = this._cableBetween(a.target!, b.target!);
      if (via) {
        ports = via.ports;
        endNames = via.names;
      }
    }
    const pair = ports[0];
    let kind: LinkKind;
    if (pair) {
      const media = [portMedium(pair.a.interface), portMedium(pair.b.interface)];
      kind = media.includes("fiber")
        ? "fiber"
        : media.includes("wireless")
          ? "wireless"
          : media.every((m) => m === "copper")
            ? "copper"
            : "logical";
    } else {
      kind = siteLink && !via ? "uplink" : "unknown";
    }
    let poe: LinkInfo["poe"];
    if (pair?.a.poe === "powered-on") poe = { from: a, to: b, port: pair.a.interface };
    else if (pair?.b.poe === "powered-on") poe = { from: b, to: a, port: pair.b.interface };
    return { link, a, b, state: this._linkState(a, b), kind, ports, endNames, poe };
  }

  /** The device-to-device link joining two layouts, oriented from the first. */
  private _cableBetween(layoutA: string, layoutB: string): Cable | undefined {
    const entry = this._entry!;
    const memo = this._memoFor(entry);
    const cacheKey = `${layoutA}\u0000${layoutB}`;
    if (memo.cables.has(cacheKey)) return memo.cables.get(cacheKey);
    const inA = new Set(this._devicesIn(entry, layoutA).map((d) => d.key));
    const inB = new Set(this._devicesIn(entry, layoutB).map((d) => d.key));
    const nodeKey = new Map(entry.nodes.map((n) => [`${n.layout}\u0000${n.name}`, n.device_key]));
    const byKey = memo.byKey;
    let best: Cable | undefined;
    for (const link of entry.links) {
      const k1 = nodeKey.get(`${link.layout}\u0000${link.node1}`);
      const k2 = nodeKey.get(`${link.layout}\u0000${link.node2}`);
      if (!k1 || !k2) continue;
      const forward = inA.has(k1) && inB.has(k2);
      if (!forward && !(inA.has(k2) && inB.has(k1))) continue;
      const [ka, kb] = forward ? [k1, k2] : [k2, k1];
      const ports = forward ? link.ports : link.ports.map((p) => ({ a: p.b, b: p.a }));
      const candidate = {
        ports,
        names: [byKey.get(ka)?.identity ?? ka, byKey.get(kb)?.identity ?? kb] as [string, string],
      };
      if (!best || (ports.length && !best.ports.length)) best = candidate;
    }
    memo.cables.set(cacheKey, best);
    return best;
  }

  private _renderLink(info: LinkInfo) {
    const { a, state, kind, poe } = info;
    const points = this._route(info);
    const radius = this._config.link_style === "elbow" ? 10 : 0;
    const d = pathData(points, radius);
    // A steady flow marks a live, detected cable; the counters the controller
    // reports are totals since boot, not rates, so they don't set the speed.
    const moving = state === "up" && kind !== "unknown" && kind !== "logical";
    return svg`
      <g class="link ${state} k-${kind}"
         @mouseenter=${(e: MouseEvent) => this._showLinkHover(info, e)}
         @mouseleave=${() => (this._hoverLink = undefined)}>
        <path class="hit" d=${d}></path>
        <path class="wire" d=${d}></path>
        ${kind === "fiber" ? svg`<path class="core" d=${d}></path>` : nothing}
        ${moving ? svg`<path class="flow" d=${d}></path>` : nothing}
        ${poe && state === "up"
          ? svg`<circle class="power" r="3.6">
              <animateMotion dur="2.2s" repeatCount="indefinite"
                path=${pathData(poe.from === a ? points : [...points].reverse(), radius)}></animateMotion>
            </circle>`
          : nothing}
      </g>
    `;
  }

  /** Shared branches have one port label at the hub instead of overlapping labels. */
  private _renderElbowPorts(links: LinkInfo[]): TemplateResult {
    type End = { from: PlacedNode; to: PlacedNode; port: PortEnd; poe: boolean; route: Point[] };
    const groups = new Map<string, End[]>();
    for (const info of links) {
      const pair = info.ports[0], route = this._route(info);
      if (!pair || route.length < 2) continue;
      const ends: End[] = [
        { from: info.a, to: info.b, port: pair.a, poe: info.poe?.from === info.a, route },
        { from: info.b, to: info.a, port: pair.b, poe: info.poe?.from === info.b, route: [...route].reverse() },
      ];
      for (const end of ends) {
        const [a, b] = end.route;
        const key = JSON.stringify([end.from.id, a.x, a.y, Math.sign(b.x - a.x), Math.sign(b.y - a.y)]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(end);
      }
    }
    const chips: ReturnType<CmrTopologyCard["_chip"]>[] = [];
    for (const group of groups.values()) {
      const { from, to, port, route } = group[0];
      const names = [...new Set(group.map(e => e.port.interface))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const text = names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3}` : "");
      const description = group.map(e => `${e.port.interface} → ${e.to.name}${e.poe ? " (PoE out)" : ""}`).join("; ");
      const make = (side?: -1 | 1) => this._chip(from, to, { ...port, interface: text }, group.some(e => e.poe), side, route, description);
      let chip = make();
      if (chips.some(c => boxesOverlap(c.box, chip.box))) {
        for (const side of [-1, 1] as const) {
          chip = make(side);
          if (!chips.some(c => boxesOverlap(c.box, chip.box))) break;
        }
      }
      chips.push(chip);
    }
    return html`${chips.map(c => c.html)}`;
  }

  private _renderPorts(info: LinkInfo) {
    const pair = info.ports[0];
    if (!pair) return nothing;
    const { a, b } = info;
    const points = this._config.link_style === "elbow" ? this._route(info) : undefined;
    const reverse = points ? [...points].reverse() : undefined;
    let chips = [
      this._chip(a, b, pair.a, info.poe?.from === a, undefined, points),
      this._chip(b, a, pair.b, info.poe?.from === b, undefined, reverse),
    ];
    // A short cable has no room for both names in line: move them to opposite
    // sides of it, each still next to its own device.
    if (boxesOverlap(chips[0].box, chips[1].box)) {
      chips = [
        this._chip(a, b, pair.a, info.poe?.from === a, -1, points),
        this._chip(b, a, pair.b, info.poe?.from === b, 1, reverse),
      ];
    }
    return html`${chips.map((chip) => chip.html)}`;
  }

  /**
   * A port name chip where the cable leaves `from`. With `side`, the chip sits
   * beside the cable (-1 above/left, 1 below/right) instead of on it.
   */
  private _chip(from: PlacedNode, to: PlacedNode, end: PortEnd, poeOut: boolean, side?: -1 | 1, route?: Point[], description?: string) {
    let p = edgePoint(from.x, from.y, to.x - from.x, to.y - from.y, side ? 4 : 8);
    if (route && route.length > 1) {
      const ux = Math.sign(route[1].x - route[0].x), uy = Math.sign(route[1].y - route[0].y);
      p = { x: route[0].x + ux * 8, y: route[0].y + uy * 8, ux, uy };
    }
    const w = end.interface.length * 6.6 + 12 + (poeOut ? 13 : 0);
    const h = 18;
    const horizontal = Math.abs(p.ux) >= Math.abs(p.uy);
    // Fractions of the chip's own size to shift by, like text-anchor.
    let fx = Math.abs(p.ux) < 0.35 ? -0.5 : p.ux > 0 ? 0 : -1;
    let fy = Math.abs(p.uy) < 0.35 ? -0.5 : p.uy > 0 ? 0 : -1;
    let dx = 0;
    let dy = 0;
    if (side) {
      if (horizontal) {
        fy = side < 0 ? -1 : 0;
        dy = side * 3;
      } else {
        fx = side < 0 ? -1 : 0;
        dx = side * 4;
      }
    }
    const x0 = p.x + fx * w + dx;
    const y0 = p.y + fy * h + dy;
    return {
      box: { x0, y0, x1: x0 + w, y1: y0 + h },
      html: html`<div class="port m-${portMedium(end.interface)} ${poeOut ? "poe" : ""}"
        style="left:${p.x + dx}px;top:${p.y + dy}px;transform:translate(${fx * 100}%,${fy * 100}%)"
        title=${description ?? (poeOut ? `${end.interface}: PoE out, powers ${to.name}` : `${end.interface} (${from.name})`)}>
        ${poeOut ? html`<ha-icon icon="mdi:flash"></ha-icon>` : nothing}${end.interface}
      </div>`,
    };
  }

  private _renderComment(info: LinkInfo) {
    const { link } = info;
    const middle = pathMiddle(this._route(info), this._config.link_style === "elbow" ? 10 : 0);
    // Detected ports say more than a comment; it stays in the hover details.
    if (!link.comment || (info.ports.length && this._config.show_ports)) return nothing;
    return html`<div class="comment" style="left:${middle.x}px;top:${middle.y}px" title=${link.comment}>
      ${link.comment}
    </div>`;
  }

  private _showLinkHover(info: LinkInfo, ev: MouseEvent): void {
    if (this._edit || this._drag?.moved) return;
    const viewport = this.renderRoot.querySelector<HTMLElement>(".viewport");
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    this._hoverLink = { info, x: ev.clientX - rect.left, y: ev.clientY - rect.top + 14 };
  }

  private _renderLinkTooltip(hover: { info: LinkInfo; x: number; y: number }): TemplateResult {
    const { info } = hover;
    const { a, b, link, poe, ports, endNames } = info;
    const traffic = (end: PortEnd) =>
      end.tx || end.rx ? html`<span class="mono">↑ ${formatCounter(end.tx)} · ↓ ${formatCounter(end.rx)}</span>` : "–";
    return html`<div class="tooltip" style="left:${Math.max(8, hover.x - 150)}px;top:${hover.y}px">
      <div class="tt-title">${a.name} ↔ ${b.name}</div>
      ${link.comment ? html`<div class="muted">${link.comment}</div>` : nothing}
      <table>
        <tr><td>Medium</td><td>${KIND_LABEL[info.kind]}</td></tr>
        ${ports.map(
          (pair) => html`
            <tr><td>${endNames[0]}</td><td class="mono">${pair.a.interface}</td></tr>
            <tr><td>${endNames[1]}</td><td class="mono">${pair.b.interface}</td></tr>
          `,
        )}
        ${poe
          ? html`<tr><td>Power</td><td><ha-icon class="inline poe" icon="mdi:flash"></ha-icon>
              ${poe.from === a ? endNames[0] : endNames[1]} <span class="mono">${poe.port}</span>
              powers ${poe.to === a ? endNames[0] : endNames[1]}</td></tr>`
          : nothing}
        ${ports[0]
          ? html`<tr><td>Traffic</td><td>${endNames[0]}: ${traffic(ports[0].a)}<br />${endNames[1]}: ${traffic(ports[0].b)}</td></tr>`
          : nothing}
      </table>
    </div>`;
  }

  private _renderNode(node: PlacedNode): TemplateResult {
    const style = `left:${node.x - NODE_W / 2}px;top:${node.y - NODE_H / 2}px;width:${NODE_W}px;height:${NODE_H}px`;
    const selected = this._edit && node.restId && this._selection.has(node.restId) ? "selected" : "";
    if (node.kind === "site") {
      const site = node.site!;
      return html`
        <div class="node site status-${site.status} ${selected} ${this._found && !this._found.has(node.id) ? "dim" : ""}" style=${style} data-node-id=${node.restId ?? ""}
             role="button" tabindex="0" aria-label="${node.name}, ${site.online} of ${site.total} online, ${this._edit ? "use arrow keys to move" : "open layout"}"
             @click=${(e: MouseEvent) => this._click(node, e)} @keydown=${(e: KeyboardEvent) => this._onNodeKey(e, node)}
             @mouseenter=${(e: MouseEvent) => this._showHover(node, e)} @mouseleave=${this._clearHover}
             @focus=${(e: Event) => this._showHover(node, e)} @blur=${this._clearHover}>
          <i class="pin"></i>
          <div class="badge"><ha-icon icon=${this._config.icons?.[node.name] ?? DEFAULT_SITE_ICON}></ha-icon></div>
          <div class="text">
            <div class="name">${node.name}</div>
            <div class="sub"><i class="dot"></i>${site.online}/${site.total} online</div>
          </div>
          <ha-icon class="chev" icon="mdi:chevron-right"></ha-icon>
        </div>
      `;
    }
    if (node.kind === "unknown" || !node.device) {
      return html`
        <div class="node unknown ${selected} ${this._found && !this._found.has(node.id) ? "dim" : ""}" style=${style} title="Not a CMR-managed device"
             data-node-id=${node.restId ?? ""} tabindex=${this._edit ? 0 : -1} role="button" aria-label=${node.name}
             @keydown=${(e: KeyboardEvent) => this._onNodeKey(e, node)}>
          <i class="pin"></i>
          <div class="badge"><ha-icon icon="mdi:help-network-outline"></ha-icon></div>
          <div class="text"><div class="name">${node.name}</div><div class="sub">Not managed</div></div>
        </div>
      `;
    }
    const device = node.device;
    const status = deviceStatus(device);
    const dim = (this._lit && !this._lit.has(device.key)) || (this._found && !this._found.has(node.id));
    return html`
      <div class="node device status-${status} ${device.controller ? "controller" : ""} ${selected} ${dim ? "dim" : ""}" style=${style} data-node-id=${node.restId ?? ""}
           role="button" tabindex="0" aria-label="${device.identity}, ${STATUS_LABEL[status]}"
           @click=${(e: MouseEvent) => this._click(node, e)} @keydown=${(e: KeyboardEvent) => this._onNodeKey(e, node)}
           @mouseenter=${(e: MouseEvent) => this._showHover(node, e)} @mouseleave=${this._clearHover}
           @focus=${(e: Event) => this._showHover(node, e)} @blur=${this._clearHover}>
        <i class="pin"></i>
        ${deviceVisual(device)}
        <div class="text">
          <div class="name">${device.identity}</div>
          <div class="sub">${modelName(device)}</div>
          <div class="ver mono" title=${device.update_available ? `${device.version} → ${device.available_version}` : ""}>
            ${device.update_available
              ? html`<span class="up"><ha-icon icon="mdi:arrow-up-circle"></ha-icon>${device.available_version}</span>`
              : (device.version ?? "–")}
          </div>
        </div>
        ${device.controller
          ? html`<span class="crown" title="CMR controller"><ha-icon icon="mdi:crown-outline"></ha-icon></span>`
          : nothing}
        ${device.alerts?.on ? html`<span class="count" title="Active alerts">${device.alerts.on}</span>` : nothing}
      </div>
    `;
  }

  /**
   * A node's card: on hover a read-only tooltip; `pinned` (after a click or
   * tap) the device popover, with the address to copy and onward links.
   */
  private _renderTooltip(hover: { node: PlacedNode; x: number; y: number }, pinned = false): TemplateResult {
    const { node } = hover;
    let body: TemplateResult;
    if (node.kind === "site") {
      const site = node.site!;
      body = html`
        <div class="tt-title">${node.name}</div>
        ${site.comment ? html`<div class="muted">${site.comment}</div>` : nothing}
        <div>${site.online} of ${site.total} devices online</div>
        <div class="muted">Click to open this layout</div>
      `;
    } else if (node.device) {
      const d = node.device;
      const entry = this._entry!;
      const used = usedPorts(entry, d, this._memoFor(entry).byKey);
      body = html`
        <div class="tt-title">${d.identity}${d.controller ? html` <span class="chip">controller</span>` : nothing}</div>
        ${d.product?.image_large
          ? html`<div class="tt-photo"><img src=${d.product.image_large} alt="" referrerpolicy="no-referrer" /></div>`
          : nothing}
        <div class="muted">${[modelName(d), modelCode(d), d.arch].filter(Boolean).join(" · ")}</div>
        ${d.product?.ports
          ? html`${renderFrontPanel(d.product, used)}<div class="muted tt-ports">${portSummary(d.product.ports)}</div>`
          : nothing}
        <table>
          <tr><td>Status</td><td class="status-${deviceStatus(d)}"><i class="dot"></i> ${STATUS_LABEL[deviceStatus(d)]}${pairingHint(d) ? ` (${pairingHint(d)})` : ""}${d.stale ? " · stale data" : ""}</td></tr>
          ${d.connected && d.connected_time != null ? html`<tr><td>Connected</td><td>for ${formatDuration(d.connected_time)}</td></tr>` : nothing}
          <tr><td>Version</td><td class="mono">${d.version ?? "–"}</td></tr>
          <tr><td>Channel</td><td>${d.channel ?? "–"}${d.available_version && d.available_version !== d.version
            ? html` <span class="muted">(${d.update_available ? "update to" : "offers"} <span class="mono">${d.available_version}</span>)</span>`
            : nothing}</td></tr>
          ${d.address
            ? html`<tr><td>Address</td><td><span class="mono">${d.address}</span>${pinned && navigator.clipboard
                ? html`<button class="copy" title="Copy the address" @click=${() => this._copy(d.address!)}>
                    ${this._copied ? "copied" : html`<ha-icon icon="mdi:content-copy"></ha-icon>`}</button>`
                : nothing}</td></tr>`
            : nothing}
          <tr><td>Uptime</td><td>${formatDuration(d.uptime)}</td></tr>
          ${d.labels.length ? html`<tr><td>Labels</td><td>${d.labels.map((l) => html`<span class="chip">${l}</span> `)}</td></tr>` : nothing}
          ${d.alerts ? html`<tr><td>Alerts</td><td>${d.alerts.on} active of ${d.alerts.total} rules</td></tr>` : nothing}
          ${used.length
            ? html`<tr><td>Links</td><td>
                ${used.slice(0, 8).map(
                  (p) => html`<div>
                    <span class="mono">${p.interface}</span>${p.poe
                      ? html` <ha-icon class="inline poe" icon="mdi:flash"></ha-icon>`
                      : nothing}
                    → ${p.peer}${p.up === false ? html` <span class="muted">(down)</span>` : nothing}
                  </div>`,
                )}
                ${used.length > 8 ? html`<div class="muted">and ${used.length - 8} more</div>` : nothing}
              </td></tr>`
            : nothing}
        </table>
        ${pinned ? this._popoverActions(d) : nothing}
      `;
    } else {
      return html``;
    }
    // The popover scrolls inside the room below its top edge.
    const room = pinned ? `;max-height:calc(100% - ${hover.y + 8}px)` : "";
    return html`<div class="tooltip ${pinned ? "pinned" : ""}" style="left:${Math.max(8, hover.x)}px;top:${hover.y}px${room}"
        role=${pinned ? "dialog" : nothing} aria-label=${pinned ? node.name : nothing}>
      ${pinned
        ? html`<button class="pop-close" title="Close" @click=${() => (this._pinned = undefined)}><ha-icon icon="mdi:close"></ha-icon></button>`
        : nothing}
      ${body}
    </div>`;
  }

  /** Onward from the popover: install the update, the device in Home Assistant, the device table, reboot. */
  private _popoverActions(d: CmrDevice): TemplateResult {
    const devicesView = this._config.views?.devices;
    const e = d.entities;
    const reboot = this._reboot?.key === d.key ? this._reboot : undefined;
    if (reboot?.state === "confirm") {
      return html`<div class="pop-confirm">
        <span>Reboot <b>${d.identity}</b>? It is back in about a minute; its clients lose the connection meanwhile.</span>
        <div class="pop-actions">
          <button class="pill on" @click=${() => this._rebootDevice(d.key, e.reboot!)}><ha-icon icon="mdi:restart"></ha-icon>Reboot</button>
          <button class="pill" @click=${() => (this._reboot = undefined)}>Cancel</button>
        </div>
      </div>`;
    }
    return html`${reboot ? html`<div class="pop-note ${reboot.state}">${reboot.text}</div>` : nothing}
    <div class="pop-actions">
      ${d.update_available && e.update
        ? html`<button class="pill on" @click=${() => moreInfo(this, e.update)}><ha-icon icon="mdi:arrow-up-circle"></ha-icon>Update</button>`
        : nothing}
      ${d.device_id
        ? html`<button class="pill" @click=${() => navigate(`/config/devices/device/${d.device_id}`)}>Device page</button>`
        : nothing}
      ${devicesView
        ? html`<button class="pill" @click=${() => navigate(viewPath(devicesView, { cmr_search: d.identity }))}>In Devices</button>`
        : nothing}
      ${e.connected
        ? html`<button class="pill" @click=${() => moreInfo(this, e.connected)}>History</button>`
        : nothing}
      ${e.reboot && d.connected && !d.pending && reboot?.state !== "busy"
        ? html`<button class="pill" @click=${() => (this._reboot = { key: d.key, state: "confirm" })}>
            <ha-icon icon="mdi:restart"></ha-icon>Reboot</button>`
        : nothing}
    </div>`;
  }

  private async _rebootDevice(key: string, entityId: string): Promise<void> {
    this._reboot = { key, state: "busy", text: "Asking the controller to reboot it…" };
    try {
      await this.hass.callService("button", "press", { entity_id: entityId });
      this._reboot = { key, state: "done", text: "Rebooting. It shows offline until it is back, in about a minute." };
    } catch (err) {
      this._reboot = { key, state: "error", text: (err as { message?: string })?.message ?? String(err) };
    }
  }

  private async _copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this._copied = true;
    } catch {
      this._copied = false;
    }
  }

  static styles = [
    baseStyles,
    frontPanelStyles,
    css`
      .card-header { padding-bottom: 4px; flex-wrap: wrap; }
      .crumbs { display: flex; align-items: center; gap: 2px; min-width: 0; flex-wrap: wrap; }
      .title { margin-right: 8px; }
      .crumb {
        all: unset; cursor: pointer; padding: 2px 6px; border-radius: 6px;
        color: var(--cmr-muted); font-size: 15px;
      }
      .crumb:hover { background: var(--cmr-surface-2); color: var(--primary-text-color); }
      .crumb.current { color: var(--primary-text-color); font-weight: 500; }
      .sep { --mdc-icon-size: 16px; color: var(--cmr-muted); }
      .roots { display: flex; gap: 4px; flex-wrap: wrap; }
      .subtitle { padding: 0 16px 6px; font-size: 12px; color: var(--cmr-muted); }
      .nothing { position: absolute; inset: 0; display: grid; place-items: center; color: var(--cmr-muted); pointer-events: none; }

      ha-card { display: flex; flex-direction: column; }
      .viewport {
        flex: 1 1 auto;
        /* One finger pans the map and two zoom it, as in Home Assistant's own map card. */
        position: relative; overflow: hidden; cursor: grab; touch-action: none;
        background-image: radial-gradient(circle, var(--cmr-line) 1px, transparent 1.2px);
        border-top: 1px solid var(--cmr-line);
      }
      .viewport:active { cursor: grabbing; }
      .world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
      /* The layout's picture sits under the cables and nodes, dimmed like the controller's GUI does. */
      .picture { position: absolute; max-width: none; pointer-events: none; user-select: none; }
      .picture.tiled { inset: 0; background-repeat: repeat; }
      .picture-frame { position: absolute; outline: 2px dashed var(--primary-color); outline-offset: -1px; pointer-events: none; }
      .viewport.picture-mode { cursor: move; }
      .select-box {
        position: absolute; pointer-events: none; border: 1px solid var(--primary-color);
        background: color-mix(in srgb, var(--primary-color) 12%, transparent);
      }
      .editing .node.selected { outline: 2px solid var(--primary-color); outline-offset: 3px; }
      .edit-controls input.scale { width: 4.5em; }
      .edit-controls .pill ha-icon { --mdc-icon-size: 16px; }
      .world.editing .node { cursor: grab; }
      .world.editing .node:active { cursor: grabbing; }
      .wires { position: absolute; inset: 0; overflow: visible; }
      .edit-bar { padding: 10px 16px; border-top: 1px solid var(--cmr-line); }
      .edit-controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .edit-controls label { display: flex; align-items: center; gap: 4px; }
      .edit-hint { color: var(--cmr-muted); font-size: 12px; margin-top: 8px; }
      .edit-message { margin-top: 8px; overflow-wrap: anywhere; }
      .editing .node:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 4px; }
      .editing .link .hit { pointer-events: none; }
      button:disabled { opacity: 0.5; cursor: default; }

      .wires { pointer-events: none; }
      .link .hit { stroke: transparent; stroke-width: 16; fill: none; pointer-events: stroke; cursor: help; }
      .link .wire { stroke: var(--cmr-muted); stroke-width: 3; fill: none; opacity: 0.45; stroke-linecap: round; }
      .link.k-fiber .wire { stroke: var(--cmr-fiber); stroke-width: 5; opacity: 0.8; }
      .link .core { stroke: var(--cmr-surface); stroke-width: 1.4; fill: none; opacity: 0.9; }
      .link.k-wireless .wire { stroke: var(--cmr-update); stroke-dasharray: 1 6; stroke-width: 3; opacity: 0.7; }
      .link.k-unknown .wire, .link.k-logical .wire { stroke-dasharray: 2 7; stroke-width: 2.4; }
      .link.down .wire { stroke: var(--cmr-offline); opacity: 0.75; }
      .link .flow {
        stroke: var(--cmr-ok); stroke-width: 3; fill: none; stroke-dasharray: 5 19; stroke-linecap: round;
        animation: flow 1.6s linear infinite; opacity: 0.9;
      }
      .link.k-fiber .flow { stroke: var(--cmr-surface); stroke-width: 2; opacity: 1; }
      @keyframes flow { to { stroke-dashoffset: -24; } }
      .link .power { fill: var(--cmr-poe); filter: drop-shadow(0 0 3px var(--cmr-poe)); }
      @media (prefers-reduced-motion: reduce) {
        .link .flow { animation: none; }
        .link .power { display: none; }
      }
      .port {
        position: absolute; display: inline-flex; align-items: center; gap: 2px; white-space: nowrap;
        font: 600 10.5px/16px var(--cmr-mono); padding: 0 5px; border-radius: 6px;
        background: var(--cmr-surface); border: 1px solid var(--cmr-line); color: var(--cmr-muted);
        --mdc-icon-size: 12px;
      }
      .port.m-fiber { border-color: color-mix(in srgb, var(--cmr-fiber) 60%, transparent); color: var(--primary-text-color); }
      .port.poe { border-color: color-mix(in srgb, var(--cmr-poe) 70%, transparent); color: var(--primary-text-color); }
      .port.poe ha-icon, ha-icon.poe { color: var(--cmr-poe); }
      ha-icon.inline { --mdc-icon-size: 14px; vertical-align: -2px; }
      .comment {
        position: absolute; transform: translate(-50%, -50%); max-width: 170px;
        padding: 2px 8px; border-radius: 999px; font-size: 10.5px; line-height: 15px;
        background: var(--cmr-surface); border: 1px solid var(--cmr-line); color: var(--cmr-muted);
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: auto;
      }

      .node {
        position: absolute; box-sizing: border-box; display: flex; align-items: center; gap: 10px;
        padding: 8px 10px; border-radius: 14px; cursor: pointer; user-select: none;
        background: var(--cmr-surface); border: 1px solid var(--cmr-line);
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08), 0 4px 14px rgba(0, 0, 0, 0.06);
        transition: transform 0.15s ease, box-shadow 0.15s ease, border-color 0.15s ease;
      }
      .node:hover { transform: translateY(-1px); border-color: var(--status, var(--primary-color)); box-shadow: 0 6px 20px rgba(0,0,0,0.12); }
      .node:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
      .node .badge {
        position: relative; flex: none; width: 42px; height: 42px; border-radius: 11px;
        display: grid; place-items: center;
        background: color-mix(in srgb, var(--status, var(--cmr-muted)) 14%, transparent);
        color: var(--status, var(--cmr-muted));
      }
      .node .badge.photo { overflow: visible; }
      .node .badge.photo img { border-radius: 11px; }
      .node .badge::after {
        content: ""; position: absolute; right: -3px; bottom: -3px; width: 11px; height: 11px;
        border-radius: 50%; background: var(--status, var(--cmr-muted)); border: 2px solid var(--cmr-surface);
      }
      .node.status-alert .badge::after, .node.status-offline .badge::after { animation: pulse 1.8s ease-out infinite; }
      /* An offline device also loses its colour, so red-dot-offline and amber-dot-alert never look alike. */
      .node.status-offline .badge img, .node.status-offline .badge ha-icon { filter: grayscale(1); opacity: 0.55; }
      .node.status-offline .name { color: var(--cmr-muted); }
      @keyframes pulse {
        0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--status) 60%, transparent); }
        100% { box-shadow: 0 0 0 9px transparent; }
      }
      .node .text { min-width: 0; flex: 1; }
      .node .name { font-weight: 600; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .node .sub { font-size: 11px; color: var(--cmr-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: flex; align-items: center; gap: 5px; }
      .node .ver { font-size: 10.5px; color: var(--cmr-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .node .ver .up { color: var(--cmr-update); font-weight: 600; display: inline-flex; align-items: center; gap: 2px; --mdc-icon-size: 12px; }
      .node.controller { border-color: color-mix(in srgb, var(--primary-color) 50%, var(--cmr-line)); }
      .node .crown { position: absolute; top: -10px; right: 10px; color: var(--primary-color); background: var(--cmr-surface); border-radius: 50%; padding: 1px; --mdc-icon-size: 16px; line-height: 0; }
      .node .count {
        position: absolute; top: -8px; left: 32px; min-width: 18px; height: 18px; border-radius: 9px;
        background: var(--cmr-alert); color: #fff; font-size: 11px; font-weight: 700; display: grid; place-items: center; padding: 0 4px;
      }
      .node.site { border-style: dashed; border-width: 1.5px; }

      /* Level of detail: zoomed far out a node is a status dot of constant
         screen size (--inv is 1/zoom), then its name only, then the card. */
      .node .pin { display: none; }
      .lod-dot .node { background: none; border-color: transparent; box-shadow: none; }
      .lod-dot .node > :not(.pin) { visibility: hidden; }
      .lod-dot .node .pin {
        display: block; position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
        width: calc(12px * var(--inv)); height: calc(12px * var(--inv)); border-radius: 50%;
        background: var(--status, var(--cmr-muted)); box-shadow: 0 0 0 calc(2px * var(--inv)) var(--cmr-surface);
      }
      .lod-dot .port, .lod-dot .comment, .lod-text .port, .lod-text .comment { display: none; }
      .lod-text .node .badge, .lod-text .node .sub, .lod-text .node .ver, .lod-text .node .chev,
      .lod-text .node .crown, .lod-text .node .count { display: none; }
      /* Names only: the status dot (the same one the far zoom draws) leads the name. */
      .lod-text .node { justify-content: center; border-color: color-mix(in srgb, var(--status, var(--cmr-line)) 45%, var(--cmr-line)); }
      .lod-text .node .pin {
        display: block; flex: none; width: 14px; height: 14px; border-radius: 50%;
        background: var(--status, var(--cmr-muted));
      }
      .lod-text .node .name { font-size: 18px; text-align: center; }

      .find {
        position: absolute; left: 10px; top: 10px; z-index: 2; display: flex; align-items: center; gap: 6px;
        padding: 4px 8px; border-radius: 10px; background: var(--cmr-surface); border: 1px solid var(--cmr-line);
        color: var(--cmr-muted); --mdc-icon-size: 16px; cursor: auto;
      }
      .find input { all: unset; width: 130px; font-size: 13px; color: var(--primary-text-color); }
      .find .hits { font-size: 11px; font-variant-numeric: tabular-nums; }
      .controls .problems { color: var(--cmr-alert); }

      .tooltip.pinned { pointer-events: auto; z-index: 4; overflow: auto; cursor: auto; box-sizing: border-box; }
      .pop-close {
        all: unset; cursor: pointer; position: absolute; top: 6px; right: 6px; line-height: 0; padding: 3px;
        border-radius: 50%; color: var(--cmr-muted); --mdc-icon-size: 18px;
      }
      .pop-close:hover { color: var(--primary-text-color); background: var(--cmr-surface-2); }
      .pop-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; --mdc-icon-size: 16px; }
      .pop-confirm { margin-top: 10px; font-size: 13px; line-height: 1.4; }
      .pop-note { margin-top: 10px; font-size: 12.5px; color: var(--cmr-muted); }
      .pop-note.error { color: var(--cmr-offline); }
      .copy {
        all: unset; cursor: pointer; margin-left: 6px; color: var(--cmr-muted); font-size: 11px;
        --mdc-icon-size: 14px; vertical-align: -2px;
      }
      .copy:hover { color: var(--primary-text-color); }
      .node.site .chev { color: var(--cmr-muted); --mdc-icon-size: 20px; }
      .node.unknown { opacity: 0.6; cursor: default; }
      .node.dim { opacity: 0.18; filter: grayscale(1); }
      .node.dim .badge::after { animation: none; }
      .hl {
        display: flex; align-items: center; gap: 8px; margin: 0 16px 8px; padding: 6px 10px; border-radius: 10px;
        font-size: 13px; background: color-mix(in srgb, var(--cmr-alert) 10%, transparent); --mdc-icon-size: 18px;
      }
      .hl > ha-icon { color: var(--cmr-alert); }
      .hl-close { all: unset; cursor: pointer; line-height: 0; color: var(--cmr-muted); border-radius: 50%; padding: 2px; }
      .hl-close:hover { color: var(--primary-text-color); background: var(--cmr-surface-2); }
      .hl.rebuild { background: var(--cmr-surface-2); }
      .hl.rebuild > ha-icon { color: var(--cmr-muted); }
      .hl.rebuild.error > ha-icon { color: var(--cmr-offline); }
      .tool {
        all: unset; cursor: pointer; line-height: 0; padding: 5px; border-radius: 8px;
        color: var(--cmr-muted); --mdc-icon-size: 18px;
      }
      .tool:hover { color: var(--primary-text-color); background: var(--cmr-surface-2); }
      .edit-tool { display: inline-flex; align-items: center; gap: 4px; line-height: 1.4; font-size: 13px; white-space: nowrap; }

      .tooltip {
        position: absolute; z-index: 3; width: 300px; padding: 10px 12px; border-radius: 12px;
        background: var(--cmr-surface); border: 1px solid var(--cmr-line);
        box-shadow: 0 8px 30px rgba(0, 0, 0, 0.18); font-size: 12px; pointer-events: none;
      }
      .tooltip .tt-title { font-weight: 600; font-size: 14px; margin-bottom: 2px; }
      .tt-photo {
        height: 110px; margin: -2px -4px 8px; border-radius: 9px; display: grid; place-items: center;
        background: var(--cmr-pedestal);
      }
      .tt-photo img { max-width: 88%; max-height: 92px; object-fit: contain; }
      .tooltip table { width: 100%; border-collapse: collapse; margin-top: 6px; }
      .tooltip td { padding: 2px 0; vertical-align: top; }
      .tooltip td:first-child { color: var(--cmr-muted); width: 1%; white-space: nowrap; padding-right: 12px; }
      .tooltip td i.dot { display: inline-block; }
      .tt-ports { text-align: center; font-size: 11px; }

      .controls { position: absolute; right: 10px; top: 10px; display: flex; flex-direction: column; gap: 4px; }
      .controls button {
        all: unset; cursor: pointer; width: 30px; height: 30px; border-radius: 8px; display: grid; place-items: center;
        background: var(--cmr-surface); border: 1px solid var(--cmr-line); color: var(--cmr-muted); --mdc-icon-size: 18px;
      }
      .controls button:hover { color: var(--primary-text-color); }
      .legend {
        position: absolute; left: 10px; bottom: 8px; display: flex; flex-wrap: wrap; gap: 4px 12px;
        font-size: 11px; color: var(--cmr-muted); background: color-mix(in srgb, var(--cmr-surface) 85%, transparent);
        padding: 4px 8px; border-radius: 8px; pointer-events: none;
      }
      .legend span { display: inline-flex; align-items: center; gap: 5px; }
      .wire-sample { display: inline-block; width: 18px; height: 0; border-top: 3px solid var(--cmr-muted); opacity: 0.8; }
      .wire-sample.k-fiber { border-top: 4px solid var(--cmr-fiber); }
      .wire-sample.k-wireless { border-top: 3px dotted var(--cmr-update); }
      .wire-sample.k-unknown { border-top: 2.5px dashed var(--cmr-muted); }
      .poe-sample { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--cmr-poe); box-shadow: 0 0 4px var(--cmr-poe); }
      @media (max-width: 600px) {
        .legend { font-size: 10px; gap: 2px 8px; max-width: calc(100% - 64px); }
        .find input { width: 84px; }
      }
    `,
  ];
}
