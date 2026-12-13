// Vanilla DOM integration for Liquid Glass UI (https://github.com/bilalgursen/liquid-glass, MIT).
// Binds the verbatim WebGL2 engine (engine.js) and DOM snapshotter (dom-snapshot.js) to standard
// HTML controls: buttons (clear/tinted), radial-bend glass cards, frosted dialog panes, and
// travelling refracting lenses for segmented navigation and tab bars.

import { drawAround, drawDom } from "./dom-snapshot.js";
import {
  DESIGN_HEIGHT,
  PULL,
  SPRINGS,
  clamp,
  cohesionSoftness,
  getGlassEngine,
  lerp,
  mixRgb,
  rgbCss,
  stepSpring,
  surfaceColorOf
} from "./engine.js";

const PRESS_SCALE = 1.08;
const HOVER_SCALE = 1.04;
const HOVER_GROW = 0.08;
const MAX_GROW_PX = 6;
const OPTION_UNITS = 80;
const OPTICS_SCALE = (OPTION_UNITS * 1.35) / 120;
const TRAVEL_W = 0.12;
const TRAVEL_H = 0.35;
const HOLD_MS = 100;
const GRACE_MS = 80;

const CARD_OPTICS = {
  bendMode: "radial",
  borderColor: "#000000",
  borderAlpha: 0.06,
  borderWidth: 0.9,
  outlineColor: "#000000",
  outlineAlpha: 0,
  outlineWidth: 0.1,
  frostMix: 1,
  frostEdge: 1,
  saturation: 1.5,
  refraction: 1,
  bendDepth: 0.7,
  bendCurve: 12,
  dispersion: 0,
  magnify: 0,
  light: 0,
  cursorLight: false,
  shadow: 0,
  dark: {
    tintColor: "#242730",
    tint: 0.62,
    borderColor: "#ffffff",
    borderAlpha: 0.38,
    outlineColor: "#000000",
    outlineAlpha: 0.17
  }
};

const PANE_OPTICS = {
  bendMode: "radial",
  borderColor: "#000000",
  borderAlpha: 0.08,
  borderWidth: 0.3,
  outlineColor: "#000000",
  outlineAlpha: 0,
  outlineWidth: 0.1,
  frostMix: 0.89,
  frostEdge: 1.15,
  saturation: 1.5,
  refraction: 1,
  bendDepth: 0.7,
  bendCurve: 12,
  dispersion: 0,
  magnify: 0,
  light: 0,
  cursorLight: false,
  shadow: 0,
  dark: {
    tintColor: "#14161c",
    tint: 0.64,
    borderColor: "#ffffff",
    borderAlpha: 0.55,
    outlineColor: "#000000",
    outlineAlpha: 0.2
  }
};

const activeRefreshers = new Set();

function prefersReducedTransparency() {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-transparency: reduce)").matches);
}

function prefersReducedMotion() {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

function attachGlassLayer(host, config = {}) {
  const engine = prefersReducedTransparency() ? null : getGlassEngine();
  if (!engine || !host || host.dataset.glassBound === "layer") return () => {};

  const {
    material = "clear",
    tint = 0.55,
    blur = 0,
    swell = true,
    pull = true,
    live = false,
    optics = null,
    backdrop = null,
    except = null
  } = config;

  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.dataset.glassCanvas = "";
  canvas.style.cssText = "position:absolute;z-index:-1;max-width:none;pointer-events:none;width:0;height:0;";
  host.prepend(canvas);

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.remove();
    return () => {};
  }

  host.dataset.glassHost = "";
  host.dataset.glassBound = "layer";

  const clear = material === "clear";
  let w = 0;
  let h = 0;
  let corner = null;
  let corners = null;
  let surface = [1, 1, 1];
  let color = [[1, 1, 1], [1, 1, 1]];
  let border = null;
  let borderAlpha = 1;
  let outline = null;
  let darkGlass = false;
  let colorT = 1;
  let unpaintable = false;
  let sampled = false;
  let pressed = false;
  let hovered = false;
  let ready = false;
  let unstretched = "";
  let unstretchedAt = "";

  const page = {
    canvas: document.createElement("canvas"),
    ctx: null,
    key: "",
    at: 0,
    stale: true,
    fill: "",
    size: "",
    lx: 0,
    ly: 0,
    sx: 0,
    sy: 0,
    pinned: [],
    painted: [],
    pins: [],
    rigid: false,
    read: "",
    scrolled: false,
    near: undefined
  };

  const press = { x: 0, v: 0 };
  const growX = { x: 0, v: 0 };
  const growY = { x: 0, v: 0 };
  const scale = { x: 1, v: 0 };
  const maxScale = () => 1 + (2 * MAX_GROW_PX) / Math.max(w, 1);

  const view = {
    canvas,
    ctx,
    dirty: true,
    visible: false,
    button: swell,
    pull: pull && swell,
    grow: 1,
    step: (dt, still) => {
      if (still) {
        press.x = growX.x = growY.x = press.v = growX.v = growY.v = 0;
        scale.x = 1;
        view.grow = 1;
        if (colorT !== 1) view.dirty = true;
        colorT = 1;
        return false;
      }
      const hov = hovered ? 1 : 0;
      const down = pressed || (swell && view.held === true);
      const target = down ? Math.min(PRESS_SCALE, maxScale()) : hov ? Math.min(HOVER_SCALE, maxScale()) : 1;
      const a = stepSpring(press, down ? 1 : 0, SPRINGS.press, dt);
      const b = stepSpring(growX, hov, SPRINGS.hoverX, dt);
      const c = stepSpring(growY, hov, SPRINGS.hoverY, dt);
      const d = stepSpring(scale, target, SPRINGS.press, dt);
      view.grow = scale.x;
      const fading = 1 - colorT > 0.004;
      colorT = fading ? colorT + (1 - colorT) * Math.min(1, dt * 14) : 1;
      return a || b || c || d || fading || (clear && live && view.visible);
    },
    lens: (refresh) => {
      if (refresh) {
        w = host.offsetWidth;
        h = host.offsetHeight;
        if (w < 2 || h < 2) {
          if (ready) {
            ready = false;
            delete host.dataset.glassReady;
          }
          return null;
        }
        const style = getComputedStyle(host);
        const pxOf = (val) => (val.endsWith("%") ? (Math.min(w, h) * parseFloat(val)) / 100 : parseFloat(val) || 0);
        const px = pxOf(style.borderTopLeftRadius);
        corner = px >= Math.min(w, h) / 2 - 0.5 ? null : px;
        const four = [px, pxOf(style.borderTopRightRadius), pxOf(style.borderBottomRightRadius), pxOf(style.borderBottomLeftRadius)];
        corners = corner !== null && four.some((r) => Math.abs(r - px) > 0.01) ? four : null;

        const s = engine.resolveColor(surfaceColorOf(host.parentElement));
        surface = [s[0], s[1], s[2]];

        if (clear) {
          const isDarkDoc = document.documentElement.dataset.theme === "dark";
          const luminance = 0.2126 * surface[0] + 0.7152 * surface[1] + 0.0722 * surface[2];
          const isDarkSurface = isDarkDoc || luminance <= 0.5;
          const custom = optics?.tintColor || style.getPropertyValue("--glass-tint").trim() || (isDarkSurface ? (optics?.dark?.tintColor ?? "") : "");
          const t = custom ? engine.resolveColor(custom) : null;
          const tc = t ? [t[0], t[1], t[2]] : isDarkSurface ? [0.09, 0.1, 0.13] : [1, 1, 1];
          const tone = 0.2126 * tc[0] + 0.7152 * tc[1] + 0.0722 * tc[2] > 0.5 ? "light" : "dark";
          if (host.dataset.glassTone !== tone) host.dataset.glassTone = tone;
          darkGlass = tone === "dark";
          color = [tc, tc];
          const line = darkGlass ? { ...optics, ...optics?.dark } : optics;
          const bc = line?.borderColor && (line.borderAlpha ?? 0) > 0 ? engine.resolveColor(line.borderColor) : null;
          border = bc ? [[bc[0], bc[1], bc[2]], [bc[0], bc[1], bc[2]]] : null;
          borderAlpha = bc ? clamp((line?.borderAlpha ?? 0) * bc[3]) : 1;
          const oc = (line?.outlineAlpha ?? 0) > 0 ? engine.resolveColor(line?.outlineColor || "#000000") : null;
          outline = oc ? { color: [oc[0], oc[1], oc[2]], alpha: clamp((line?.outlineAlpha ?? 0) * oc[3]) } : null;
          colorT = 1;
          sampled = true;
        } else {
          const had = "glassReady" in host.dataset;
          const transition = host.style.transition;
          host.style.transition = "none";
          if (had) delete host.dataset.glassReady;
          const st = getComputedStyle(host);
          const fill = engine.resolveColor(st.backgroundColor);
          const bw = st.borderTopStyle === "solid" ? parseFloat(st.borderTopWidth) || 0 : 0;
          const bc = engine.resolveColor(st.borderTopColor);
          const cannot = st.backgroundImage !== "none" || (st.borderTopStyle !== "solid" && st.borderTopStyle !== "none");
          if (had) {
            host.dataset.glassReady = "";
            void getComputedStyle(host).backgroundColor;
          }
          host.style.transition = transition;
          const next = mixRgb(surface, [fill[0], fill[1], fill[2]], fill[3]);
          const nextBorder = bw > 0 && bc[3] > 0.02 ? mixRgb(next, [bc[0], bc[1], bc[2]], bc[3]) : null;
          unpaintable = cannot || (fill[3] < 0.02 && !nextBorder);
          const now = sampled ? mixRgb(color[0], color[1], colorT) : next;
          const nowBorder = sampled && border ? mixRgb(border[0], border[1], colorT) : (nextBorder ?? next);
          const changed = sampled && (now.some((v, i) => Math.abs(v - next[i]) > 0.004) || Boolean(border) !== Boolean(nextBorder));
          color = [now, next];
          border = nextBorder ? [nowBorder, nextBorder] : null;
          colorT = changed ? 0 : 1;
          sampled = true;
          if (changed) engine.wake();
        }
      }

      if (w < 2 || h < 2 || unpaintable) {
        if (ready) {
          ready = false;
          delete host.dataset.glassReady;
        }
        return null;
      }

      const p = clamp(press.x, -0.12, 1.15);
      const s = Math.max(0.5, scale.x);
      const k = lerp(1, Math.min(PRESS_SCALE, maxScale()), p) / s;
      const grow = (h * HOVER_GROW) / s;
      const hy = (h / 2) * k + grow * growY.x;
      const reach = (w / 2) * k + grow * growX.x;
      const px = view.pulled?.sx ?? 1;
      const py = view.pulled?.sy ?? 1;
      const most = px === 1 && py === 1 ? 0 : Math.max(w, h) <= PULL.smallUntil ? PULL.smallStretchMax : PULL.stretchMax;
      const melt = swell ? Math.ceil(cohesionSoftness(h) / 4) + 3 : 0;
      const cast = (optics?.shadow ?? 1) > 0;
      const softly = (swell ? 34 : 34 * 0.6) * Math.max(0.05, optics?.shadowSoftness ?? 1) * 1.5;
      const below = ((swell ? 22 : 22 * 0.5) * Math.max(0, optics?.shadowOffset ?? 1) * 1.6 + softly) / DESIGN_HEIGHT;
      const beside = cast && (optics?.shadowSoftness ?? 1) > 1 ? Math.ceil((h * softly) / DESIGN_HEIGHT) + 8 : 0;
      const besideFor = (stretch) => Math.max(8, Math.ceil(reach * (1 + stretch) - w / 2 + 2), melt, beside);
      const aboveFor = (stretch) => Math.max(10, Math.ceil(hy * (1 + stretch) - h / 2 + 2), melt, Math.ceil(beside / 3));
      const padX = besideFor(most);
      const padTop = aboveFor(most);
      const padBottom = !cast ? padTop : Math.round(h * Math.max(0.8, below + 0.08) + 4) + (beside ? 8 : 0);
      const pullRoom = most ? { x: padX - besideFor(0), top: padTop - aboveFor(0) } : undefined;

      const origin = `${padX + w / 2}px ${padTop + h / 2}px`;
      const undo = px === 1 && py === 1 ? "" : `${(1 / px).toFixed(6)} ${(1 / py).toFixed(6)}`;
      if (undo !== unstretched || (undo && origin !== unstretchedAt)) {
        canvas.style.transformOrigin = unstretchedAt = origin;
        canvas.style.scale = unstretched = undo;
      }

      const rect = host.getBoundingClientRect();
      const pc = clamp(press.x);
      const unit = h / DESIGN_HEIGHT;
      const bevel = lerp(DESIGN_HEIGHT * 0.42, 62, pc);
      const radius = corner === null ? 999 : corner * (hy / (h / 2));
      const each = corners ? corners.map((r) => r * (hy / (h / 2))) : undefined;
      const strength = Math.max(clamp(optics?.light ?? 1, 0, 3), 1e-4);

      return {
        left: -padX - host.clientLeft,
        top: -padTop - host.clientTop,
        width: w + 2 * padX,
        height: h + padTop + padBottom,
        room: pullRoom,
        unit,
        cx: padX + w / 2,
        cy: padTop + h / 2,
        hx: ((w / 2) * k + grow * growX.x) * px,
        hy: hy * py,
        radius,
        corners: each,
        bodyX: 0,
        bevel: (corner === null ? bevel : Math.min(bevel, (radius / unit) * 1.2)) * Math.max(0.05, optics?.bevel ?? 1),
        band: corner === null ? undefined : bevel * 0.35 * Math.max(0.05, optics?.bendDepth ?? 1),
        shadow: (0.12 * lerp(0.55, 1, pc) * Math.max(0, optics?.shadow ?? 1)) / strength,
        shadowSoftness: 34 * lerp(0.6, 1, pc) * Math.max(0.05, optics?.shadowSoftness ?? 1),
        shadowOffset: 22 * lerp(0.5, 1, pc) * Math.max(0, optics?.shadowOffset ?? 1),
        shadowFlush: optics?.shadowFlush,
        strength,
        tune: optics ? {
          rim: optics.rim,
          rimWidth: optics.rimWidth,
          fresnel: optics.fresnel,
          inner: optics.inner,
          reflection: optics.reflection,
          caustic: optics.caustic,
          mirror: optics.mirror,
          bendCurve: optics.bendCurve,
          bendDepth: optics.bendDepth,
          saturation: optics.saturation,
          frostEdge: optics.frostEdge
        } : undefined,
        color: mixRgb(color[0], color[1], colorT),
        border: border ? mixRgb(border[0], border[1], colorT) : undefined,
        borderAlpha: clear ? borderAlpha : undefined,
        borderWidth: clear ? optics?.borderWidth : undefined,
        outline: clear && outline ? { ...outline, width: Math.max(0, optics?.outlineWidth ?? 1) } : undefined,
        surface,
        edgeClear: 0.2,
        cursorLight: optics?.cursorLight ?? true,
        pointerLight: true,
        reflection: !clear ? undefined : {
          height: h,
          live,
          paint: (around, reachPx) => {
            const r = host.getBoundingClientRect();
            const box = {
              left: r.left + (r.width - w) / 2 - padX,
              top: r.top + (r.height - h) / 2 - padTop,
              width: w + 2 * padX,
              height: h + padTop + padBottom
            };
            drawAround(around, (backdrop ? host.closest(backdrop) : null) ?? document.body, box, reachPx, {
              skip: (el) => el === host || el.hasAttribute("data-glass-skip") || (Boolean(except) && el.matches(except)),
              onStale: dirty
            });
          }
        },
        refraction: !clear ? undefined : {
          paint: (back) => {
            back.translate(padX, padTop);
            const fill = rgbCss(surface);
            const recoloured = fill !== page.fill;
            page.fill = fill;
            back.fillStyle = fill;
            back.fillRect(-padX, -padTop, w + 2 * padX, h + padTop + padBottom);
            const root = (backdrop ? host.closest(backdrop) : null) ?? document.body;
            const r = host.getBoundingClientRect();
            const lx = r.left + (r.width - w) / 2;
            const ly = r.top + (r.height - h) / 2;
            const target = back.canvas;
            const key = `${target.width}:${target.height}:${Math.round(lx * 2)}:${Math.round(ly * 2)}:${Math.round(scrollX)}:${Math.round(scrollY)}`;
            const now = performance.now();
            if (!page.ctx) page.ctx = page.canvas.getContext("2d");
            const region = { left: lx - padX, top: ly - padTop, right: lx + w + padX, bottom: ly + h + padBottom };
            const dx = lx - page.lx + scrollX - page.sx;
            const dy = ly - page.ly + scrollY - page.sy;
            const touching = page.pinned.filter((el) => {
              const b = el.getBoundingClientRect();
              return b.width > 0 && b.height > 0 && b.right > region.left && b.left < region.right && b.bottom > region.top && b.top < region.bottom;
            });
            const still = scrollX === page.sx && scrollY === page.sy
              ? touching.every((el) => page.painted.includes(el))
              : page.rigid && !touching.length && !page.pins.some((b) => b.right > dx - padX && b.left < dx + w + padX && b.bottom > dy - padTop && b.top < dy + h + padBottom);
            const rides = !live && still && page.size === `${target.width}:${target.height}` && Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05;
            const byScroll = page.scrolled;
            page.scrolled = false;
            if (page.near !== view.near) {
              page.near = view.near;
              page.stale = true;
            }
            const aged = now - page.at > (live ? 16 : 140);
            const carried = rides && byScroll;
            const moved = key !== page.key;
            const again = Boolean(page.ctx) && (page.stale || recoloured || (moved && !rides) || (aged && !carried));
            if (page.ctx && again) {
              page.stale = false;
              page.key = key;
              page.at = now;
              page.size = `${target.width}:${target.height}`;
              page.lx = lx;
              page.ly = ly;
              page.sx = scrollX;
              page.sy = scrollY;
              if (page.canvas.width !== target.width || page.canvas.height !== target.height) {
                page.canvas.width = target.width;
                page.canvas.height = target.height;
              }
              const at = back.getTransform();
              const pc2 = page.ctx;
              pc2.setTransform(1, 0, 0, 1, 0, 0);
              pc2.clearRect(0, 0, page.canvas.width, page.canvas.height);
              pc2.setTransform(at.a, at.b, at.c, at.d, at.e, at.f);
              const found = { pinned: [], touched: false, loose: false };
              drawDom(pc2, root, {
                origin: { left: lx, top: ly },
                region,
                pinnedIn: region,
                skip: (el) => el === host || el.hasAttribute("data-glass-skip") || Boolean(view.near?.includes(el)) || (Boolean(except) && el.matches(except)),
                onStale: () => {
                  page.stale = true;
                  view.dirty = true;
                  engine.wake();
                },
                found
              });
              page.pinned = found.pinned;
              page.rigid = !found.loose;
              page.painted = [];
              page.pins = [];
              for (const el of found.touched ? found.pinned : []) {
                const b = el.getBoundingClientRect();
                if (!(b.width > 0 && b.height > 0 && b.right > region.left && b.left < region.right && b.bottom > region.top && b.top < region.bottom)) continue;
                page.painted.push(el);
                page.pins.push({ left: b.left - lx, top: b.top - ly, right: b.right - lx, bottom: b.bottom - ly });
              }
            }
            back.save();
            back.setTransform(1, 0, 0, 1, 0, 0);
            back.drawImage(page.canvas, 0, 0);
            back.restore();
            const read = `${target.width}:${target.height}`;
            const shifted = read !== page.read;
            page.read = read;
            return again || recoloured || shifted;
          },
          refract: lerp(44, 37, pc) * Math.max(0, optics?.refraction ?? 1),
          magnify: Math.max(0, optics?.magnify ?? 0),
          dispersion: Math.max(0, optics?.dispersion ?? 0.12),
          blurCenter: Math.max(0, optics?.clearBlur ?? 0.35),
          blurEdge: Math.max(0, optics?.clearBlurEdge ?? 2.2),
          frost: clamp(darkGlass ? (optics?.dark?.tint ?? tint) : tint),
          blur,
          blurMix: optics?.frostMix,
          radial: optics?.bendMode === "radial" ? 0.065 * Math.max(0, optics?.refraction ?? 1) : undefined
        },
        screenX: rect.left + rect.width / 2,
        screenY: rect.top + rect.height / 2,
        scale: rect.width / Math.max(w * px, 1e-3)
      };
    },
    drawn: () => {
      if (ready) return;
      ready = true;
      host.dataset.glassReady = "";
    },
    lost: () => {
      ready = false;
      delete host.dataset.glassReady;
      view.grow = 1;
    }
  };

  const isDisabled = () => host.matches(":disabled, [aria-disabled='true']");
  const ensureCanvas = () => {
    if (canvas.parentElement !== host) {
      host.prepend(canvas);
      ready = false;
      delete host.dataset.glassReady;
    }
  };
  const dirty = () => {
    ensureCanvas();
    page.stale = true;
    view.dirty = true;
    engine.wake();
  };
  const onDown = () => {
    if (!swell || isDisabled()) return;
    pressed = true;
    engine.wake();
  };
  const onUp = () => {
    pressed = false;
    engine.wake();
  };
  const onEnter = (e) => {
    if (!swell || e.pointerType !== "mouse" || isDisabled()) return;
    hovered = true;
    dirty();
  };
  const onLeave = () => {
    pressed = false;
    hovered = false;
    dirty();
  };

  host.addEventListener("pointerdown", onDown);
  host.addEventListener("pointerup", onUp);
  host.addEventListener("pointercancel", onUp);
  host.addEventListener("pointerenter", onEnter);
  host.addEventListener("pointerleave", onLeave);
  host.addEventListener("glass-measure", dirty);

  const io = new IntersectionObserver(([entry]) => {
    view.visible = entry.isIntersecting;
    if (!view.visible && ready) {
      ready = false;
      delete host.dataset.glassReady;
    }
    dirty();
  });
  io.observe(host);

  const ro = new ResizeObserver(dirty);
  ro.observe(host);

  const mo = new MutationObserver(dirty);
  mo.observe(host, {
    childList: true,
    attributes: true,
    attributeFilter: ["class", "disabled", "aria-pressed", "aria-checked", "aria-selected", "data-state"]
  });

  const onScroll = (e) => {
    const box = e.target instanceof Element ? e.target : null;
    if (!box) page.scrolled = true;
    else if (box.contains(host)) page.stale = true;
    else {
      const a = box.getBoundingClientRect();
      const b = canvas.getBoundingClientRect();
      if (!(a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom)) return;
    }
    view.repaint = true;
    engine.wake();
  };
  if (clear) window.addEventListener("scroll", onScroll, { passive: true, capture: true });

  engine.add(view);
  activeRefreshers.add(dirty);

  return () => {
    activeRefreshers.delete(dirty);
    engine.remove(view);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    io.disconnect();
    ro.disconnect();
    mo.disconnect();
    host.removeEventListener("pointerdown", onDown);
    host.removeEventListener("pointerup", onUp);
    host.removeEventListener("pointercancel", onUp);
    host.removeEventListener("pointerenter", onEnter);
    host.removeEventListener("pointerleave", onLeave);
    host.removeEventListener("glass-measure", dirty);
    if (clear) window.removeEventListener("scroll", onScroll, { capture: true });
    delete host.dataset.glassReady;
    delete host.dataset.glassTone;
    delete host.dataset.glassBound;
    canvas.remove();
  };
}

// ── Travelling Liquid Glass Lens (adapted verbatim from glass-lens.tsx) ──────

const svgCache = new WeakMap();

function drawSvg(ctx, el, color, x, y, w, h, redraw) {
  let byColor = svgCache.get(el);
  if (!byColor) svgCache.set(el, (byColor = new Map()));
  let img = byColor.get(color);
  if (!img) {
    const clone = el.cloneNode(true);
    clone.removeAttribute("class");
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("width", String(w));
    clone.setAttribute("height", String(h));
    clone.style.color = color;
    img = new Image();
    img.onload = redraw;
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`;
    byColor.set(color, img);
  }
  if (img.complete && img.naturalWidth) ctx.drawImage(img, x, y, w, h);
}

const isVisibleCssColor = (c) => Boolean(c) && c !== "transparent" && !/rgba\(.*,\s*0\)$/.test(c) && !/\/\s*0\)$/.test(c);

function paintOptions(back, front, root, selectedColor, through, redraw) {
  const o = root.getBoundingClientRect();
  const walk = (el) => {
    if (el instanceof HTMLCanvasElement || el.classList.contains("nav-indicator") || el.hasAttribute("data-glass-highlight")) return;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden") return;
    const r = el.getBoundingClientRect();
    const x = r.left - o.left;
    const y = r.top - o.top;
    if (el instanceof SVGSVGElement) {
      if (r.width < 1 || r.height < 1) return;
      drawSvg(back, el, through(st.color), x, y, r.width, r.height, redraw);
      drawSvg(front, el, selectedColor, x, y, r.width, r.height, redraw);
      return;
    }
    if (el === root && r.width > 1 && r.height > 1 && isVisibleCssColor(st.backgroundColor)) {
      const radius = Math.min(parseFloat(st.borderTopLeftRadius) || 0, r.width / 2, r.height / 2);
      back.beginPath();
      back.roundRect(x, y, r.width, r.height, radius);
      back.fillStyle = st.backgroundColor;
      back.fill();
    }
    for (const n of el.childNodes) {
      if (n instanceof Element) walk(n);
      else if (n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) {
        const range = document.createRange();
        range.selectNodeContents(n);
        const m = range.getBoundingClientRect();
        if (m.width < 1) continue;
        const text = n.textContent.trim();
        for (const [ctx, col] of [[back, through(st.color)], [front, selectedColor]]) {
          ctx.font = `${st.fontStyle} ${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
          ctx.letterSpacing = st.letterSpacing === "normal" ? "0px" : st.letterSpacing;
          ctx.textAlign = "left";
          ctx.textBaseline = "alphabetic";
          const mt = ctx.measureText(text);
          ctx.fillStyle = col;
          ctx.fillText(text, m.left - o.left, m.top - o.top + (m.height - mt.fontBoundingBoxAscent - mt.fontBoundingBoxDescent) / 2 + mt.fontBoundingBoxAscent);
        }
      }
    }
  };
  walk(root);
}

function cornerOf(el, w, h) {
  const v = getComputedStyle(el).borderTopLeftRadius;
  return v.endsWith("%") ? (Math.min(w, h) * parseFloat(v)) / 100 : parseFloat(v) || 0;
}

function attachGlassLens(root, config = {}) {
  const engine = prefersReducedTransparency() ? null : getGlassEngine();
  if (!engine || !root || root.dataset.glassBound === "lens") return () => {};

  const optionSelector = config.optionSelector || '[role="tab"], [role="radio"], a[data-section], button[data-range]';
  const isSelected = config.isSelected || ((el) =>
    el.getAttribute("aria-current") === "page" ||
    el.getAttribute("aria-selected") === "true" ||
    el.getAttribute("aria-pressed") === "true" ||
    el.classList.contains("active")
  );

  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.dataset.glassCanvas = "";
  canvas.style.cssText = "position:absolute;z-index:30;max-width:none;pointer-events:none;width:0;height:0;";
  root.prepend(canvas);

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.remove();
    return () => {};
  }

  root.dataset.glassHost = "";
  root.dataset.glassBound = "lens";

  let target = null;
  let active = false;
  let pressed = false;
  let finger = -1;
  let byKey = false;
  let dragX = null;
  let apart = false;
  let leaving = false;
  let holdTimer = 0;
  let graceTimer = 0;
  let color = [1, 1, 1];
  let surface = [1, 1, 1];
  let selectedColor = "#0f172a";
  let track = [1, 1, 1];
  let wasTraveling = false;

  const mx = { x: 0, v: 0 };
  const my = { x: 0, v: 0 };
  const mw = { x: 0, v: 0 };
  const mh = { x: 0, v: 0 };
  const mr = { x: 0, v: 0 };
  const press = { x: 0, v: 0 };
  const bud = { x: 1, v: 0 };

  const luminance = (c) => {
    const [r, g, b] = c.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const reads = (css) => {
    const c = engine.resolveColor(css);
    const a = luminance([0, 1, 2].map((i) => lerp(track[i], c[i], c[3])));
    const b = luminance(track);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  const through = (own) => (reads(selectedColor) >= reads(own) ? selectedColor : own);

  const place = (b) => {
    mx.x = b.x;
    my.x = b.y;
    mw.x = b.w;
    mh.x = b.h;
    mr.x = b.r ?? Math.min(b.w, b.h) / 2;
    mx.v = my.v = mw.v = mh.v = mr.v = 0;
  };

  const options = () => [...root.querySelectorAll(optionSelector)].map((el) => {
    const a = root.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    return { el, x: b.left - a.left + b.width / 2, y: b.top - a.top + b.height / 2, w: b.width, h: b.height };
  });

  const clampGoal = (x, all, near, r) => {
    const xs = all.map((o) => o.x);
    return { x: clamp(x, Math.min(...xs), Math.max(...xs)), y: near.y, w: near.w, h: near.h, r };
  };

  const nearest = (x, y, list = options()) => {
    let best = null;
    let d = Infinity;
    for (const o of list) {
      const dd = Math.abs(o.x - x) + Math.abs(o.y - y) * 4;
      if (dd < d) {
        d = dd;
        best = o;
      }
    }
    return best;
  };

  const stop = () => {
    active = false;
    press.x = press.v = 0;
    apart = leaving = false;
    bud.x = 1;
    bud.v = 0;
    if (target) place(target);
    delete root.dataset.glassMoving;
    delete root.dataset.glassTraveling;
    view.dirty = true;
    window.setTimeout(() => {
      const selected = [...root.querySelectorAll(optionSelector)].find(isSelected);
      if (!active && selected) selectedColor = getComputedStyle(selected).color;
    }, 350);
  };

  const start = () => {
    if (active || !target) return;
    place(target);
    active = true;
  };

  const view = {
    canvas,
    ctx,
    dirty: false,
    visible: false,
    step: (dt, still) => {
      if (!active || !target) return false;
      if (still) {
        stop();
        return false;
      }
      let goal = target;
      const dragging = dragX !== null;
      if (dragging) {
        const all = options();
        const px = dragX ?? mx.x;
        const near = nearest(px, my.x, all);
        if (near && all.length) goal = clampGoal(px, all, near, target.r);
      } else if (apart) {
        goal = { x: mx.x, y: my.x, w: mw.x, h: mh.x, r: target.r };
      }
      const spring = dragging ? SPRINGS.drag : SPRINGS.slide;
      const a = stepSpring(mx, goal.x, spring, dt);
      const b = stepSpring(my, goal.y, spring, dt);
      const c = stepSpring(mw, goal.w, spring, dt);
      const d = stepSpring(mh, goal.h, spring, dt);
      const f = goal.r !== null && stepSpring(mr, goal.r, spring, dt);
      const traveling = !dragging && Math.hypot(mx.x - goal.x, my.x - goal.y) > target.w * 0.06;
      if (wasTraveling && !traveling && !pressed && !apart && !leaving) engine.light(view, { brief: true });
      wasTraveling = traveling;
      const open = pressed || traveling || apart;
      if (!open || leaving) delete root.dataset.glassTraveling;
      else if ("glassMoving" in root.dataset) root.dataset.glassTraveling = "";
      const e = stepSpring(press, open ? 1 : 0, SPRINGS.press, dt);
      const g = stepSpring(bud, leaving ? 0 : 1, SPRINGS.press, dt);
      if (leaving && bud.x < 0.02) {
        stop();
        return false;
      }
      const moving = a || b || c || d || e || f || g;
      if (!moving && !pressed && !apart && !engine.lit(view)) stop();
      return moving;
    },
    lens: () => {
      if (!active || !target) return null;
      const s = clamp(bud.x, 0, 1.15);
      if (s < 0.02) return null;
      const p = clamp(press.x, -0.12, 1.15);
      const pc = clamp(press.x);
      const frost = 1 - pc;
      const padX = 16;
      const tall = Math.max(target.h, mh.x);
      const padTop = Math.round(tall * 0.3 + 6);
      const padBottom = Math.round(tall * 1.1 + 8);
      const box = root.getBoundingClientRect();
      const unit = (mh.x / OPTION_UNITS) * s;
      const swell = 1 + TRAVEL_H * p;
      const hx = (mw.x / 2) * (1 + TRAVEL_W * p) * s;
      const hy = (mh.x / 2) * swell * s;
      const bevel = lerp(OPTION_UNITS * 0.42, 62 * OPTICS_SCALE, pc);
      const pill = target.r === null;
      const radius = pill ? 999 : Math.min(mr.x * swell * s, hx, hy);

      return {
        left: -padX,
        top: -padTop,
        width: root.offsetWidth + 2 * padX,
        height: root.offsetHeight + padTop + padBottom,
        unit,
        cx: padX + mx.x,
        cy: padTop + my.x,
        hx,
        hy,
        radius,
        bodyX: 0,
        bevel: pill ? bevel : Math.min(bevel, (radius / unit) * 1.2),
        band: pill ? undefined : bevel * 0.35,
        shadow: 0.12 * lerp(0.55, 1, pc),
        shadowSoftness: 34 * OPTICS_SCALE * lerp(0.6, 1, pc),
        shadowOffset: 22 * OPTICS_SCALE * lerp(0.5, 1, pc),
        strength: pc,
        color,
        surface,
        edgeClear: 0,
        refraction: {
          paint: (back, front) => {
            back.translate(padX, padTop);
            front.translate(padX, padTop);
            paintOptions(back, front, root, selectedColor, through, () => {
              view.dirty = true;
              engine.wake();
            });
          },
          refract: lerp(6, 37, pc) * OPTICS_SCALE * lerp(0.06, 1, pc),
          magnify: 0.12 * pc,
          dispersion: 0.12 * pc,
          blurCenter: lerp(0.35, 4, frost),
          blurEdge: lerp(2.2, 4, frost),
          frost
        },
        cursorLight: true,
        pointerLight: true,
        reflection: {
          height: tall,
          paint: (around, reach) => {
            drawAround(around, document.body, {
              left: box.left - padX,
              top: box.top - padTop,
              width: root.offsetWidth + 2 * padX,
              height: root.offsetHeight + padTop + padBottom
            }, reach, {
              skip: (el) => el === canvas || el.hasAttribute("data-glass-skip"),
              onStale: () => {
                view.dirty = true;
                engine.wake();
              }
            });
          }
        },
        screenX: box.left + mx.x,
        screenY: box.top + my.x
      };
    },
    drawn: () => {
      if (!active || "glassMoving" in root.dataset) return;
      root.dataset.glassMoving = "";
      root.dataset.glassTraveling = "";
    },
    lost: () => {
      clearTimeout(holdTimer);
      clearTimeout(graceTimer);
      pressed = false;
      finger = -1;
      dragX = null;
      stop();
    }
  };

  const measure = () => {
    const el = [...root.querySelectorAll(optionSelector)].find(isSelected);
    if (!el) return null;
    const a = root.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    if (b.width < 2 || b.height < 2) return null;
    const isDark = document.documentElement.dataset.theme === "dark";
    const pillColorCss = getComputedStyle(root).getPropertyValue("--glass-lens-fill").trim() || (isDark ? "#2c313d" : "#ffffff");
    const c = engine.resolveColor(pillColorCss);
    color = [c[0], c[1], c[2]];
    const s = engine.resolveColor(surfaceColorOf(root.parentElement));
    surface = [s[0], s[1], s[2]];
    const t = engine.resolveColor(getComputedStyle(root).backgroundColor);
    track = [lerp(s[0], t[0], t[3]), lerp(s[1], t[1], t[3]), lerp(s[2], t[2], t[3])];
    if (!active) selectedColor = getComputedStyle(el).color;
    const r = cornerOf(el, b.width, b.height);
    return { x: b.left - a.left + b.width / 2, y: b.top - a.top + b.height / 2, w: b.width, h: b.height, r: r >= Math.min(b.width, b.height) / 2 - 0.5 ? null : r };
  };

  const sync = (slide) => {
    const keepColor = selectedColor;
    const old = target;
    const next = measure();
    const same = Boolean(next && old) &&
      Math.abs(next.x - old.x) < 0.5 &&
      Math.abs(next.y - old.y) < 0.5 &&
      Math.abs(next.w - old.w) < 0.5 &&
      Math.abs(next.h - old.h) < 0.5 &&
      next.r === old.r;
    if (same) return;
    if (apart) {
      apart = leaving = false;
      clearTimeout(graceTimer);
    }
    if (!slide || byKey || !next || !old || !view.visible || prefersReducedMotion()) {
      target = next;
      if (active && !pressed) stop();
      return;
    }
    selectedColor = keepColor;
    start();
    target = next;
    engine.wake();
  };

  sync(false);

  let downX = 0;
  let moved = false;
  const localX = (e) => e.clientX - root.getBoundingClientRect().left;
  const localY = (e) => e.clientY - root.getBoundingClientRect().top;

  const appear = () => {
    holdTimer = 0;
    if (!pressed || active || !target || !view.visible) return;
    const all = options();
    if (!all.length) return;
    const x = dragX ?? downX;
    const near = nearest(x, target.y, all);
    if (!near) return;
    place(clampGoal(x, all, near, target.r));
    bud.x = bud.v = 0;
    press.x = 1;
    press.v = 0;
    apart = active = true;
    dragX = x;
    engine.wake();
  };

  const leave = () => {
    graceTimer = 0;
    if (!apart || pressed) return;
    leaving = true;
    engine.wake();
  };

  const onMove = (e) => {
    if (e.pointerId !== finger) return;
    const x = localX(e);
    if (!moved && Math.abs(x - downX) < 4) return;
    moved = true;
    dragX = x;
    if (holdTimer) {
      clearTimeout(holdTimer);
      appear();
    }
    engine.wake();
  };

  const onUp = (e) => {
    if (e.pointerId !== finger) return;
    finger = -1;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    clearTimeout(holdTimer);
    holdTimer = 0;
    pressed = false;
    if (moved && dragX !== null && e.type === "pointerup") {
      const near = nearest(dragX, localY(e));
      if (near && !isSelected(near.el)) near.el.click();
      else apart = false;
    }
    if (apart) {
      if (e.type === "pointercancel") leave();
      else graceTimer = window.setTimeout(leave, GRACE_MS);
    }
    dragX = null;
    engine.wake();
  };

  const onDown = (e) => {
    byKey = false;
    if (e.button !== 0 || finger !== -1 || prefersReducedMotion() || !target || !view.visible) return;
    const option = e.target instanceof Element ? e.target.closest(optionSelector) : null;
    if (!option || option.matches(":disabled, [aria-disabled='true']")) return;
    clearTimeout(holdTimer);
    clearTimeout(graceTimer);
    if (leaving) stop();
    pressed = true;
    finger = e.pointerId;
    moved = false;
    downX = localX(e);
    if (!active && !isSelected(option)) holdTimer = window.setTimeout(appear, HOLD_MS);
    else start();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    engine.wake();
  };

  const onKey = () => { byKey = true; };
  const onDragStart = (e) => { if (finger !== -1) e.preventDefault(); };

  root.addEventListener("pointerdown", onDown);
  root.addEventListener("keydown", onKey, { capture: true });
  root.addEventListener("dragstart", onDragStart);

  const io = new IntersectionObserver(([entry]) => {
    view.visible = entry.isIntersecting;
    if (view.visible && !active) sync(false);
  });
  io.observe(root);

  const ro = new ResizeObserver(() => {
    if (!active) sync(false);
  });
  ro.observe(root);

  const mo = new MutationObserver(() => {
    if (canvas.parentElement !== root) root.prepend(canvas);
    requestAnimationFrame(() => sync(true));
  });
  mo.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-current", "aria-selected", "aria-pressed", "class"]
  });

  const refresh = () => {
    if (!active) sync(false);
    view.dirty = true;
    engine.wake();
  };

  engine.add(view);
  activeRefreshers.add(refresh);

  return () => {
    activeRefreshers.delete(refresh);
    engine.remove(view);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    io.disconnect();
    ro.disconnect();
    mo.disconnect();
    root.removeEventListener("pointerdown", onDown);
    root.removeEventListener("keydown", onKey, { capture: true });
    root.removeEventListener("dragstart", onDragStart);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    clearTimeout(holdTimer);
    clearTimeout(graceTimer);
    delete root.dataset.glassMoving;
    delete root.dataset.glassTraveling;
    delete root.dataset.glassBound;
    canvas.remove();
  };
}

export function refreshLiquidGlass() {
  if (typeof window === "undefined") return;
  for (const fn of activeRefreshers) fn();
}

export function initLiquidGlass() {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  if (prefersReducedTransparency()) return;

  const bindAll = () => {
    for (const el of document.querySelectorAll("[data-glass]")) {
      const kind = el.dataset.glass;
      if (kind === "button") {
        attachGlassLayer(el, { material: "clear", tint: 0.54, blur: 2, swell: true, pull: true });
      } else if (kind === "tinted") {
        attachGlassLayer(el, { material: "tinted", swell: true, pull: true });
      } else if (kind === "card") {
        attachGlassLayer(el, { material: "clear", tint: 0.78, blur: 4, swell: false, pull: false, optics: CARD_OPTICS });
      } else if (kind === "pane") {
        attachGlassLayer(el, { material: "clear", tint: 0.6, blur: 10.25, swell: false, pull: false, optics: PANE_OPTICS });
      }
    }
    for (const el of document.querySelectorAll("[data-glass-lens]")) {
      attachGlassLens(el);
    }
  };

  bindAll();

  // Re-measure dialog glass panes the moment a native <dialog> opens.
  const dialogObserver = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.target instanceof HTMLDialogElement && mutation.target.open) {
        requestAnimationFrame(() => refreshLiquidGlass());
      }
    }
  });
  for (const dialog of document.querySelectorAll("dialog")) {
    dialogObserver.observe(dialog, { attributes: true, attributeFilter: ["open"] });
  }

  // Keep glass surfaces aligned after view navigation or font load.
  window.addEventListener("dashboardnavigate", () => {
    refreshLiquidGlass();
    requestAnimationFrame(() => refreshLiquidGlass());
  });
  document.fonts?.ready.then(() => refreshLiquidGlass());
}
