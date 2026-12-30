import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';
import {clamp, mix, mixColor, smoothstep, smootherstep, FALLBACK_PALETTE} from './physics.js';

const TAU = 2 * Math.PI;
const FALLBACK_ACCENT = [0.39, 0.62, 0.92];
const WHITE = [1, 1, 1];
const BLACK = [0, 0, 0];
const drawingAreas = new WeakMap();

export function canvas(paint, properties = {}) {
    const actor = new St.DrawingArea({can_focus: false, ...properties});
    actor.connect('repaint', area => {
        const cr = area.get_context();
        try {
            const [width, height] = area.get_surface_size();
            if (width > 0 && height > 0) {
                drawingAreas.set(cr, area);
                paint(cr, width, height);
            }
        } finally {
            drawingAreas.delete(cr);
            cr.$dispose();
        }
    });
    return actor;
}

export function squircleRadius(width, height, setting) {
    return Math.min(width, height) * 0.118 * setting / 24;
}

export function drawG2RoundedRect(cr, x, y, w, h, radius) {
    const r = clamp(radius, 0, Math.min(w, h) / 2);
    const right = x + w;
    const bottom = y + h;
    const kOuter = 0.20;
    const kInner = 0.60;
    const kContinuousCornerMid = 0.80;
    const kExit = 0.40;
    const midX = 0.80;
    const midY = 0.20;
    const corners = [
        [right - r, y, right, y, right, y + r],
        [right, bottom - r, right, bottom, right - r, bottom],
        [x + r, bottom, x, bottom, x, bottom - r],
        [x, y + r, x, y, x + r, y],
    ];
    cr.newSubPath();
    cr.moveTo(x + r, y);
    for (const [sx, sy, ox, oy, ex, ey] of corners) {
        const ax = ox - sx;
        const ay = oy - sy;
        const bx = ex - ox;
        const by = ey - oy;
        cr.lineTo(sx, sy);
        cr.curveTo(sx + ax * kOuter, sy + ay * kOuter, sx + ax * kInner, sy + ay * kInner,
            sx + ax * midX + bx * midY, sy + ay * midX + by * midY);
        cr.curveTo(ox + bx * kExit, oy + by * kExit,
            ox + bx * kContinuousCornerMid, oy + by * kContinuousCornerMid, ex, ey);
    }
    cr.closePath();
}

function roundRect(cr, x, y, w, h, r) {
    r = clamp(r, 0, Math.min(w, h) / 2);
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, Math.PI * 1.5);
    cr.closePath();
}

const SURFACE_INSET = 0.65;
const BLUR_EDGE_TUCK = 0.75;

function surfaceOutline(cr, width, height, radius, circular, inset = SURFACE_INSET) {
    const w = Math.max(0, width - inset * 2);
    const h = Math.max(0, height - inset * 2);
    if (circular)
        roundRect(cr, inset, inset, w, h, radius - inset);
    else
        drawG2RoundedRect(cr, inset, inset, w, h, radius - inset);
}

// Filling or clipping closes the square seam. Stroking leaves that edge open.
function drawerOutline(cr, width, height, direction, inset = 0) {
    const r = Math.max(0, Math.min(width, height) / 2 - inset);
    cr.save();
    if (direction < 0) {
        cr.translate(width, 0);
        cr.scale(-1, 1);
    }
    cr.newSubPath();
    cr.moveTo(0, inset);
    cr.arc(width - inset - r, inset + r, r, -Math.PI / 2, 0);
    cr.arc(width - inset - r, height - inset - r, r, 0, Math.PI / 2);
    cr.lineTo(0, height - inset);
    cr.restore();
}

function framebufferBounds(framebuffer, width, height) {
    const modelview = framebuffer.get_modelview_matrix();
    const projection = framebuffer.get_projection_matrix();
    const x = framebuffer.get_viewport_x();
    const y = framebuffer.get_viewport_y();
    const halfWidth = framebuffer.get_viewport_width() / 2;
    const halfHeight = framebuffer.get_viewport_height() / 2;
    const project = (localX, localY) => {
        const vertex = new Graphene.Vec4().init(localX, localY, 0, 1);
        const point = projection.transform_vec4(modelview.transform_vec4(vertex));
        return [
            x + halfWidth * (1 + point.get_x() / point.get_w()),
            y + halfHeight * (1 - point.get_y() / point.get_w()),
        ];
    };
    return [...project(0, 0), ...project(width, height)];
}

function surfaceClipMask(cogl, width, height, radius, scale, circular) {
    const inset = SURFACE_INSET + BLUR_EDGE_TUCK;
    const maskWidth = Math.ceil(width * scale);
    const maskHeight = Math.ceil(height * scale);
    const pixels = new Uint8Array(maskWidth * maskHeight);
    const cr = new Cairo.Context(new Cairo.ImageSurface(Cairo.Format.A8, 1, 1));
    try {
        surfaceOutline(cr, width, height, radius, circular, inset);
        for (let row = 0; row < Math.ceil(maskHeight / 2); row++) {
            // Integrate horizontal coverage over four samples of the Cairo outline.
            const edges = [];
            for (let sample = 0; sample < 4; sample++) {
                const y = height * (row + (sample + 0.5) / 4) / maskHeight;
                if (y < inset)
                    continue;
                let edge = inset;
                if (y < radius) {
                    let inside = clamp(radius, inset, width / 2);
                    while (inside - edge > 0.0625 / scale) {
                        const mid = (edge + inside) / 2;
                        if (cr.inFill(mid, y))
                            inside = mid;
                        else
                            edge = mid;
                    }
                    edge = inside;
                }
                edges.push(edge * maskWidth / width);
            }
            const start = Math.floor(Math.min(maskWidth / 2, ...edges));
            const interior = Math.ceil(Math.max(start, ...edges));
            const rowStart = row * maskWidth;
            for (let x = start; x < interior; x++) {
                const alpha = edges.reduce((sum, edge) =>
                    sum + Math.max(0, Math.min(x + 1, maskWidth - edge) - Math.max(x, edge)), 0);
                pixels[rowStart + x] = pixels[rowStart + maskWidth - 1 - x] = Math.round(alpha * 255 / 4);
            }
            pixels.fill(Math.round(edges.length * 255 / 4), rowStart + interior, rowStart + maskWidth - interior);
            const opposite = (maskHeight - 1 - row) * maskWidth;
            if (opposite !== rowStart)
                pixels.copyWithin(opposite, rowStart, rowStart + maskWidth);
        }
    } finally {
        cr.$dispose();
    }
    return Cogl.Texture2D.new_from_data(cogl, maskWidth, maskHeight, Cogl.PixelFormat.A_8, maskWidth, pixels);
}

function renderTarget(cogl, width, height) {
    const texture = Cogl.Texture2D.new_with_size(cogl, width, height);
    const framebuffer = Cogl.Offscreen.new_with_texture(texture);
    framebuffer.orthographic(0, 0, width, height, 0, 1);
    return {texture, framebuffer};
}

function texturePipeline(cogl, texture, layer = 0, pipeline = Cogl.Pipeline.new(cogl)) {
    pipeline.set_layer_texture(layer, texture);
    pipeline.set_layer_filters(layer, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
    pipeline.set_layer_wrap_mode(layer, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
    return pipeline;
}

// Warp the blurred sample on layer 0, before layer 1 applies the antialiased mask.
const backdropLens = Cogl.Snippet.new(Cogl.SnippetHook.TEXTURE_LOOKUP, `
    uniform float brightness;
    uniform float isLiquid;
    uniform float isCompact;
    uniform float rimAlpha;
    uniform vec2 widgetSize;
    uniform float cornerRadius;
    uniform vec4 captureRect;
    uniform float refractionStrength;
    uniform float chromaticDispersion;
    float smootherstep(float x) {
        float t = clamp(x, 0.0, 1.0);
        return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
    }
    float lensDistance(vec2 p, float minD) {
        vec2 halfSize = widgetSize * 0.5;
        float r = clamp(cornerRadius, 0.0, min(halfSize.x, halfSize.y));
        vec2 q = abs(p - halfSize) - (halfSize - r);
        float outer = max(q.x, q.y);
        float inner = min(q.x, q.y);
        if (outer < 0.0) {
            // Smooth the interior max where the two side normals meet.
            float k = clamp(minD * 0.018, 2.8, 7.0);
            float width = min(k, -(q.x + q.y));
            float blend = max(width - (outer - inner), 0.0);
            return r - outer - 0.25 * blend * blend / width;
        }
        if (inner <= 0.0)
            return r - outer;
        if (isCompact > 0.5)
            return r - length(q);
        // Match the Cairo G2 corner at its diagonal midpoint (0.80 r, 0.80 r).
        const float g2Power = 3.106284;
        return r - outer * pow(1.0 + pow(inner / outer, g2Power), 1.0 / g2Power);
    }
    float bandFalloff(float dist, float w, float hold) {
        float t = clamp(dist / max(1.0, w), 0.0, 1.0);
        if (t <= hold)
            return 1.0 - (1.0 - hold) * (1.0 - pow(1.0 - t / hold, 2.0));
        return hold * max(0.0, 1.0 - smootherstep((t - hold) / (1.0 - hold)));
    }
    float compactHighlightBand(float facing, float d, float minD) {
        float ang = clamp((facing - 0.35) / 0.65, 0.0, 1.0);
        if (ang == 0.0)
            return 0.0;
        float bw = clamp(minD * 0.018, 2.0, 4.0) * pow(ang, 0.4);
        return ang * (1.0 - smootherstep(d / bw));
    }
    vec3 lensSample(sampler2D source, vec2 samplePx) {
        if (isCompact > 0.5) {
            float r = clamp(cornerRadius, 1.0, 0.5 * min(widgetSize.x, widgetSize.y));
            vec2 center = clamp(samplePx, vec2(r), widgetSize - vec2(r));
            vec2 radial = samplePx - center;
            samplePx = center + radial * min(1.0, (r - 1.0) / max(length(radial), 0.0001));
        }
        vec2 uv = captureRect.xy + clamp(samplePx / widgetSize, 0.0, 1.0) * captureRect.zw;
        #if __VERSION__ >= 130
            return texture(source, uv).rgb;
        #else
            return texture2D(source, uv).rgb;
        #endif
    }
    vec3 liquidLens(sampler2D source, vec2 uvBase, vec4 base) {
        vec2 uvLocal = clamp((uvBase - captureRect.xy) / captureRect.zw, 0.0, 1.0);
        vec2 p = uvLocal * widgetSize;
        float minD = min(widgetSize.x, widgetSize.y);
        float d = lensDistance(p, minD);
        float bandScale = isCompact > 0.5 ? 2.0 : 1.0;
        float bodyW = clamp(minD * 0.30, 28.0, 96.0) * bandScale;
        if (d >= bodyW)
            return base.rgb;
        const vec2 delta = vec2(0.75, 0.0);
        vec2 n = vec2(lensDistance(p - delta.xy, minD) - lensDistance(p + delta.xy, minD),
                      lensDistance(p - delta.yx, minD) - lensDistance(p + delta.yx, minD));
        n /= max(length(n), 0.0001);
        float scale = clamp(minD * 0.88, 24.0, 78.0);
        float rimW = clamp(minD * 0.020, 1.8, 4.0) * bandScale;
        float shoulderW = clamp(minD * 0.072, 6.0, 20.0) * bandScale;
        float edge = pow(max(0.0, 1.0 - smootherstep(d / rimW)), 0.58);
        float profile = edge * 0.78 + pow(bandFalloff(d, shoulderW, 0.36), 1.18) * 0.18
                      + pow(bandFalloff(d, bodyW, 0.24), 3.35) * 0.04;
        float amp = scale * 0.5 * 0.95 * profile * refractionStrength;
        vec2 offsetPx = vec2(-0.22 * n.x + 0.92 * n.y, -0.22 * n.y - 0.92 * n.x) * amp;
        float chroma = chromaticDispersion * (1.0 - smootherstep(d / clamp(minD * 0.028, 2.5, 5.0)));
        vec2 samplePx = p + offsetPx;
        vec3 warped = vec3(lensSample(source, samplePx + n * chroma).r,
                           lensSample(source, samplePx).g,
                           lensSample(source, samplePx - n * chroma).b);
        vec3 color = mix(base.rgb, warped, 0.58);
        if (isCompact > 0.5) {
            float facing = -(n.x + n.y) * 0.70710678;
            float highlight = clamp(0.90 * compactHighlightBand(facing, d, minD)
                                  + 0.38 * compactHighlightBand(-facing, d, minD), 0.0, 1.0);
            float bottom = widgetSize.y - p.y;
            float lip = bottom / 2.8;
            float shoulder = (bottom - 10.0) / 6.5;
            float sideFade = smootherstep(min(p.x, widgetSize.x - p.x) / max(1.0, cornerRadius));
            float reflection = (0.30 * exp(-lip * lip) + 0.14 * exp(-shoulder * shoulder)) * sideFade;
            color = mix(color, vec3(base.a), clamp((highlight + reflection) * rimAlpha, 0.0, 1.0));
        }
        return color;
    }
`, `
    if (isLiquid > 0.5)
        cogl_texel.rgb = liquidLens(cogl_sampler0, cogl_tex_coord0_in.xy, cogl_texel);
    cogl_texel.rgb *= brightness;
`);

// GObject keeps registered type names for the lifetime of the Shell process.
export const RoundedBackdrop = GObject.registerClass(class RoundedBackdrop extends St.Widget {
    _init() {
        super._init({visible: false, reactive: false, can_focus: false});
        this.cornerRadius = 0;
        this.circular = false;
        this._liquidBlurRadius = 5.04;
        this._acrylicBlurRadius = 18.0;
        this._refractionStrength = 1.0;
        this._chromaticDispersion = 0.55;
        this.setAppearance('liquid_glass', true);
    }

    setOptics(liquidBlur, acrylicBlur, refraction, dispersion) {
        this._liquidBlurRadius = liquidBlur;
        this._acrylicBlurRadius = acrylicBlur;
        this._refractionStrength = refraction;
        this._chromaticDispersion = dispersion;
        this.queue_redraw();
    }

    setAppearance(material, dark) {
        this._material = material;
        this._isLiquid = material === 'liquid_glass';
        this._blurRadius = material === 'mica_like' ? 0
            : this._isLiquid ? this._liquidBlurRadius : this._acrylicBlurRadius;
        this._brightness = 1.0;
        this._rimAlpha = dark ? 0.38 : 0.52;
        this.queue_redraw();
    }

    _prepareBlur(cogl, width, height, radius) {
        const capture = renderTarget(cogl, width, height);
        // Downsample large captures before Clutter's Gaussian pass.
        let downscale = 1;
        while (radius / downscale > 12 && Math.min(width, height) / downscale > 256)
            downscale *= 2;
        const w = Math.ceil(width / downscale);
        const h = Math.ceil(height / downscale);
        const filtered = renderTarget(cogl, w, h);
        const quad = new Clutter.ActorBox({x1: 0, y1: 0, x2: w, y2: h});
        const blur = Clutter.BlurNode.new(w, h, radius / downscale);
        blur.add_rectangle(quad);
        const source = Clutter.PipelineNode.new(texturePipeline(cogl, capture.texture));
        source.add_rectangle(quad);
        blur.add_child(source);
        const output = texturePipeline(cogl, filtered.texture);
        output.set_layer_combine(1, 'RGBA = MODULATE (PREVIOUS, TEXTURE[A])');
        output.add_layer_snippet(0, backdropLens);
        return {cogl, capture, filtered, blur, output, width, height, radius};
    }

    vfunc_paint(context) {
        const framebuffer = context.get_framebuffer();
        const [width, height] = this.get_size();
        if (!framebuffer || this._blurRadius === 0 || Math.min(width, height) <= 2 * (SURFACE_INSET + BLUR_EDGE_TUCK))
            return;
        const bounds = framebufferBounds(framebuffer, width, height);
        if (!bounds.every(Number.isFinite) || bounds[2] <= bounds[0] || bounds[3] <= bounds[1])
            return;
        const [left, top, right, bottom] = bounds;
        const resourceScale = this.get_resource_scale();
        const radius = this._blurRadius * resourceScale;
        // Sample past the popup's rectangular bounds so the blur kernel has
        // desktop pixels to read even along the straight edges of the card.
        const pad = Math.ceil(radius * 1.5);
        const x = Math.max(0, Math.floor(left) - pad);
        const y = Math.max(0, Math.floor(top) - pad);
        const w = Math.min(framebuffer.get_width(), Math.ceil(right) + pad) - x;
        const h = Math.min(framebuffer.get_height(), Math.ceil(bottom) + pad) - y;
        if (w < 1 || h < 1)
            return;
        const cogl = framebuffer.get_context();
        let buffers = this._buffers;
        if (buffers?.width !== w || buffers.height !== h || buffers.radius !== radius || buffers.cogl !== cogl) {
            buffers = this._prepareBlur(cogl, w, h, radius);
            this._buffers = buffers;
        }
        const geometry = [width, height, this.cornerRadius, resourceScale, this.circular].join(',');
        if (this._mask?.geometry !== geometry || this._mask.cogl !== cogl) {
            const texture = surfaceClipMask(cogl, width, height, this.cornerRadius, resourceScale, this.circular);
            this._mask = {cogl, geometry, texture};
        }
        const {capture, filtered, blur, output} = buffers;
        if (output.get_layer_texture(1) !== this._mask.texture)
            texturePipeline(cogl, this._mask.texture, 1, output);
        const blit = Clutter.BlitNode.new(framebuffer);
        blit.add_blit_rectangle(x, y, 0, 0, w, h);
        context.push_framebuffer(capture.framebuffer);
        try {
            blit.paint(context);
        } finally {
            context.pop_framebuffer();
        }
        context.push_framebuffer(filtered.framebuffer);
        try {
            blur.paint(context);
        } finally {
            context.pop_framebuffer();
        }
        const captureRect = [(left - x) / w, (top - y) / h, (right - left) / w, (bottom - top) / h];
        output.set_uniform_1f(output.get_uniform_location('brightness'), this._brightness);
        output.set_uniform_1f(output.get_uniform_location('isLiquid'), this._isLiquid ? 1.0 : 0.0);
        output.set_uniform_1f(output.get_uniform_location('isCompact'), this.circular ? 1.0 : 0.0);
        output.set_uniform_1f(output.get_uniform_location('rimAlpha'), this._rimAlpha);
        output.set_uniform_float(output.get_uniform_location('widgetSize'), 2, 1, [width, height]);
        output.set_uniform_1f(output.get_uniform_location('cornerRadius'), this.cornerRadius);
        output.set_uniform_float(output.get_uniform_location('captureRect'), 4, 1, captureRect);
        output.set_uniform_1f(output.get_uniform_location('refractionStrength'), this._refractionStrength);
        output.set_uniform_1f(output.get_uniform_location('chromaticDispersion'), this._chromaticDispersion);
        // Layer 0 uses the capture coordinates. Layer 1 maps the mask to the actor.
        framebuffer.draw_textured_rectangle(output, 0, 0, width, height,
            captureRect[0], captureRect[1], captureRect[0] + captureRect[2], captureRect[1] + captureRect[3]);
    }
});

function radial(cr, x, y, radius, rgb, alpha, middle = 0.28) {
    const glow = new Cairo.RadialGradient(x, y, 0, x, y, Math.max(1, radius));
    glow.addColorStopRGBA(0, ...rgb, alpha);
    glow.addColorStopRGBA(0.50, ...rgb, alpha * middle);
    glow.addColorStopRGBA(1, ...rgb, 0);
    cr.setSource(glow);
    cr.paint();
}

function isTransparent(material) {
    return material === 'transparent' || material === 'transparent_borderless';
}

function transparentTint(accent, dark) {
    const value = Math.max(...accent);
    const chroma = value - Math.min(...accent);
    const limit = dark ? 0.46 : 0.36;
    const scale = chroma > value * limit ? value * limit / chroma : 1;
    const color = accent.map(channel => value - (value - channel) * scale);
    const [r, g, b] = color;
    const luma = r * 0.2126 + g * 0.7152 + b * 0.0722;
    const cap = (dark ? 48 : 118) / 255;
    return luma > cap ? color.map(channel => channel * cap / luma) : color;
}

function pillColor(material, dark) {
    if (material === 'mica_like')
        return dark ? [42 / 255, 42 / 255, 47 / 255, 0.784] : [243 / 255, 243 / 255, 246 / 255, 0.831];
    if (material === 'acrylic')
        return dark ? [32 / 255, 32 / 255, 36 / 255, 0.847] : [248 / 255, 248 / 255, 250 / 255, 0.918];
    return dark ? [24 / 255, 26 / 255, 32 / 255, 0.784] : [251 / 255, 252 / 255, 1, 0.871];
}

function strokeFresnel(cr, w, h, radius, circular, dark, rimAlpha, inset = 0.325, fresnelOpacity = 1) {
    surfaceOutline(cr, w, h, radius, circular, inset);
    cr.setLineWidth(0.65);
    cr.setSourceRGBA(...BLACK, (dark ? 0.463 : 0.345) * rimAlpha * fresnelOpacity);
    cr.stroke();
}

const GLASS_RIM_STOPS = [
    [0.00, 0.722, 0.816], [0.12, 0.439, 0.565], [0.42, 0.110, 0.157],
    [0.64, 0.141, 0.212], [0.88, 0.478, 0.596], [1.00, 0.682, 0.776],
];

function glassRimGradient(top, bottom, dark, opacity, minAlpha = 0, alphaBoost = 0) {
    const rim = new Cairo.LinearGradient(0, top, 0, bottom);
    for (const [stop, darkAlpha, lightAlpha] of GLASS_RIM_STOPS) {
        const stopAlpha = dark ? darkAlpha : lightAlpha;
        const alpha = Math.min(1, Math.max(minAlpha, stopAlpha + alphaBoost));
        rim.addColorStopRGBA(stop, ...WHITE, alpha * opacity);
    }
    return rim;
}

function strokeGlassRim(cr, w, h, radius, dark, rimAlpha, highlightWidth = 1.0, circular = false,
    rimBrightness = 1, fresnelOpacity = 1) {
    surfaceOutline(cr, w, h, radius, circular, 0.65);
    cr.setLineWidth(highlightWidth);
    cr.setSource(glassRimGradient(0, h, dark, rimAlpha * rimBrightness));
    cr.stroke();
    strokeFresnel(cr, w, h, radius, circular, dark, rimAlpha, 0.65, fresnelOpacity);
}

function tintedRimColor(art) {
    return (art?.accent ?? FALLBACK_ACCENT).map(channel => mix(channel, 1, 0.35));
}

function diagonalRimGradient(w, h, dark, opacity, color = WHITE) {
    const rim = new Cairo.LinearGradient(0, 0, w, h);
    rim.addColorStopRGBA(0.00, ...color, (dark ? 0.471 : 0.627) * opacity);
    rim.addColorStopRGBA(0.46, ...color, (dark ? 0.188 : 0.282) * opacity);
    rim.addColorStopRGBA(1.00, ...color, (dark ? 0.345 : 0.439) * opacity);
    return rim;
}

const DRAWER_RIM_STOPS = [
    [0.00, 0.408, 0.345], [0.12, 0.533, 0.447], [0.34, 0.643, 0.557],
    [0.58, 0.596, 0.510], [0.84, 0.525, 0.439], [1.00, 0.384, 0.322],
];

function dynamicTransportBorderBrush(w, h, direction, dark, art, opacity) {
    const rim = new Cairo.LinearGradient(direction === 1 ? 0 : w, 0, direction === 1 ? w : 0, h);
    const color = art?.accent ?? FALLBACK_ACCENT;
    for (const [stop, darkAlpha, lightAlpha] of DRAWER_RIM_STOPS)
        rim.addColorStopRGBA(stop, ...color, (dark ? darkAlpha : lightAlpha) * opacity);
    return rim;
}

// One stadium stroke. Accent sits on the transport side; the album side stays neutral.
export function islandBorderBrush(width, height, direction, dark, art, opacity) {
    const accent = tintedRimColor(art);
    const neutral = dark ? WHITE : BLACK;
    const base = (dark ? 0.212 : 0.149) * opacity;
    const tint = Math.min(0.72, base + 0.22 * opacity);
    const brush = new Cairo.LinearGradient(0, height / 2, width, height / 2);
    if (direction < 0) {
        brush.addColorStopRGBA(0.00, ...accent, tint);
        brush.addColorStopRGBA(0.34, ...accent, tint * 0.42);
        brush.addColorStopRGBA(0.52, ...neutral, base);
        brush.addColorStopRGBA(1.00, ...neutral, base);
    } else if (direction > 0) {
        brush.addColorStopRGBA(0.00, ...neutral, base);
        brush.addColorStopRGBA(0.48, ...neutral, base);
        brush.addColorStopRGBA(0.66, ...accent, tint * 0.42);
        brush.addColorStopRGBA(1.00, ...accent, tint);
    } else {
        brush.addColorStopRGBA(0, ...neutral, base);
        brush.addColorStopRGBA(1, ...neutral, base);
    }
    return brush;
}

export function drawIslandBorder(cr, width, height, state) {
    const {dark, art, drawerDirection = 0, rimAlpha = 1, rimBrightness = 1} = state;
    if (width <= 3 || height <= 3 || rimAlpha <= 0)
        return;
    surfaceOutline(cr, width, height, height / 2, true, 0.5);
    cr.setLineWidth(1.0);
    cr.setSource(islandBorderBrush(width, height, drawerDirection, dark, art, rimAlpha * rimBrightness));
    cr.stroke();
}

export function accentColor(art, dark) {
    return (art?.accent ?? FALLBACK_ACCENT).map(channel => mix(channel, dark ? 1 : 0.06, dark ? 0.39 : 0.34));
}

export function drawSpectrum(cr, width, height, levels, art, dark) {
    if (!levels.length)
        return;
    const stride = width / levels.length;
    const barWidth = Math.min(5, stride * 0.68);
    cr.setSourceRGBA(...accentColor(art, dark), 0.76);
    for (let i = 0; i < levels.length; i++) {
        const h = levels[i] * height;
        if (h < 0.3)
            continue;
        roundRect(cr, (i + 0.5) * stride - barWidth / 2, height - h,
            barWidth, h, Math.min(h, barWidth) / 2);
    }
    cr.fill();
}

export function blendWashSurfaces({washSurface = null, prevWashSurface = null, washFade = 1}) {
    if (washFade >= 1 || washSurface === prevWashSurface)
        return washSurface;
    if (washFade <= 0)
        return prevWashSurface;
    // Blend at artwork resolution so the shell and card can apply their own opacity and mask.
    const reference = washSurface ?? prevWashSurface;
    const blend = new Cairo.ImageSurface(Cairo.Format.ARGB32, reference.getWidth(), reference.getHeight());
    const cr = new Cairo.Context(blend);
    try {
        cr.setOperator(Cairo.Operator.ADD);
        if (prevWashSurface) {
            cr.setSourceSurface(prevWashSurface, 0, 0);
            cr.paintWithAlpha(1 - washFade);
        }
        if (washSurface) {
            cr.setSourceSurface(washSurface, 0, 0);
            cr.paintWithAlpha(washFade);
        }
    } finally {
        cr.$dispose();
    }
    return blend;
}

function paintAlbumWash(cr, art, width, height, opacity, fadeFromBottom = false) {
    const surface = blendWashSurfaces(art);
    if (!surface)
        return;
    const direction = fadeFromBottom === true || fadeFromBottom === 'bottom-up' ? 'bottom-up'
        : fadeFromBottom === 'top-down' ? 'top-down' : 'uniform';
    cr.save();
    cr.clipPreserve();
    const surfaceHeight = surface.getHeight();
    cr.scale(width / surface.getWidth(), height / surfaceHeight);
    cr.setSourceSurface(surface, 0, 0);
    const source = cr.getSource();
    source.setFilter(Cairo.Filter.BILINEAR);
    source.setExtend(Cairo.Extend.PAD);
    if (direction === 'uniform') {
        cr.paintWithAlpha(opacity);
    } else {
        // The scaled surface spans the shell from y = 0 to y = height.
        const mask = new Cairo.LinearGradient(0, 0, 0, surfaceHeight);
        const topDown = direction === 'top-down';
        mask.addColorStopRGBA(0, ...WHITE, topDown ? opacity : 0);
        for (let i = 0; i <= 32; i++) {
            const t = i / 32;
            const alpha = opacity * smoothstep(t);
            mask.addColorStopRGBA(mix(0.10, 1, t), ...WHITE, topDown ? opacity - alpha : alpha);
        }
        cr.mask(mask);
    }
    cr.restore();
}

function fillWithAlbumWash(cr, art, width, height, opacity) {
    cr.fillPreserve();
    paintAlbumWash(cr, art, width, height, opacity);
    cr.newPath();
}

export function drawMaterial(cr, width, height, state) {
    const {
        material, dark, art, tint = 0, washStrength = tint, corner, pill, compact = false,
        drawerDirection = 0, noRim = false, rimAlpha = 1,
        radius = pill ? Math.min(width, height) / 2 : squircleRadius(width, height, corner),
        washDirection = 'bottom-up',
        shellWashDark = 0.72, shellWashLight = 0.88,
        rimBrightness = 1, fresnelOpacity = 1,
    } = state;
    const circular = pill || compact;
    const clear = isTransparent(material);
    const liquid = material === 'liquid_glass';
    const borderless = material === 'transparent_borderless';
    const washEnabled = !pill && !clear && (!liquid || !compact) && washStrength > 0;
    const spatialWash = washEnabled && (art?.washSurface || art?.prevWashSurface);
    if (drawerDirection)
        drawerOutline(cr, width, height, drawerDirection);
    else
        surfaceOutline(cr, width, height, radius, circular);
    if (clear) {
        const color = transparentTint(art?.accent ?? FALLBACK_ACCENT, dark);
        const alpha = pill ? (borderless ? 0.08 : 0.16) * tint : (dark ? 0.376 : 0.227);
        cr.setSourceRGBA(...color, alpha);
    } else if (pill || material === 'mica_like') {
        cr.setSourceRGBA(...pillColor(material, dark));
    } else if (liquid) {
        if (spatialWash) {
            const shellWash = (dark ? shellWashDark : shellWashLight) * clamp(washStrength, 0, 1.2);
            paintAlbumWash(cr, art, width, height, shellWash, washDirection);
        }
        cr.setSourceRGBA(...(dark ? [...WHITE, 0.016] : [246 / 255, 248 / 255, 252 / 255, 0.161]));
        cr.fillPreserve();
        cr.setSourceRGBA(...WHITE, dark ? 0.032 : 0.098);
    } else {
        cr.setSourceRGBA(...(dark ? BLACK : WHITE), dark ? 0 : 0.549);
    }
    if (spatialWash && !liquid) {
        const shellWash = dark ? shellWashDark : shellWashLight;
        const acrylicWash = (dark ? 0.36 : 0.24) * shellWash / (dark ? 0.72 : 0.88);
        fillWithAlbumWash(cr, art, width, height, acrylicWash * clamp(washStrength, 0, 1.2));
    } else if (washEnabled && art && !spatialWash) {
        cr.fillPreserve();
        const endAlpha = (liquid ? 0.30 : 0.42) * washStrength;
        if (washDirection === 'uniform') {
            cr.setSourceRGBA(...art.accent, endAlpha);
        } else {
            const topDown = washDirection === 'top-down';
            const wash = new Cairo.LinearGradient(0, topDown ? height : 0, 0, topDown ? 0 : height);
            wash.addColorStopRGBA(0, ...art.dominant, liquid ? 0 : 0.24 * washStrength);
            wash.addColorStopRGBA(liquid ? 0.45 : 0.50, ...art.accent, liquid ? 0 : 0.32 * washStrength);
            wash.addColorStopRGBA(1, ...art.accent, endAlpha);
            cr.setSource(wash);
        }
        cr.fill();
    } else {
        cr.fill();
    }
    if (noRim || borderless || rimAlpha <= 0 || width <= 3 || height <= 3)
        return;
    const rim = rimAlpha * rimBrightness;
    if (drawerDirection) {
        drawerOutline(cr, width, height, drawerDirection, 0.82 / 2);
        cr.setLineWidth(0.82);
        cr.setSource(dynamicTransportBorderBrush(width, height, drawerDirection, dark, art, rim));
        cr.stroke();
        return;
    }
    if (pill) {
        surfaceOutline(cr, width, height, radius, circular, 0.5);
        cr.setLineWidth(1.0);
        cr.setSourceRGBA(...(dark ? WHITE : BLACK), (dark ? 0.212 : 0.149) * rim);
        cr.stroke();
        return;
    }
    if (liquid) {
        if (!compact)
            strokeGlassRim(cr, width, height, radius, dark, rimAlpha, 1.0, circular, rimBrightness, fresnelOpacity);
        return;
    }
    if (!clear && !compact)
        strokeFresnel(cr, width, height, radius, circular, dark, rimAlpha, 0.325, fresnelOpacity);
    surfaceOutline(cr, width, height, radius, circular);
    cr.setLineWidth(compact ? 1.15 : 1.0);
    if (clear)
        cr.setSourceRGBA(...(dark ? WHITE : BLACK), (dark ? 0.212 : 0.149) * rim);
    else
        cr.setSource(diagonalRimGradient(width, height, dark, rim));
    cr.stroke();
}

function pointerRimGradient(x, y, color, peak) {
    const rim = new Cairo.RadialGradient(x, y, 0, x, y, 160);
    rim.addColorStopRGBA(0, ...color, peak);
    rim.addColorStopRGBA(0.25, ...color, 0.72 * peak);
    rim.addColorStopRGBA(0.50, ...color, 0.25 * peak);
    rim.addColorStopRGBA(0.75, ...color, 0.04 * peak);
    rim.addColorStopRGBA(1, ...color, 0);
    return rim;
}

export function drawSurfaceLight(cr, w, h, {
    corner, art, dark, material, ripples = [], seam, pointer, panel = false, compact = false,
    radius = squircleRadius(w, h, corner),
    hoverLight = 1, rippleLight = 1,
}) {
    cr.save();
    if (seam)
        drawerOutline(cr, w, h, seam.atRight ? -1 : 1);
    else
        surfaceOutline(cr, w, h, radius, compact);
    const boostLight = material === 'liquid_glass' && !dark && !compact;
    const pointerAlpha = Math.min(1, (pointer?.alpha ?? 0) * (boostLight ? 1.15 : 1));
    if (pointerAlpha > 0) {
        const {x, y} = pointer;
        const rimBoost = boostLight ? 1.35 : 1;
        const peak = Math.min(1, ((dark ? 140 : 175) / 255) * pointer.alpha * rimBoost * hoverLight);
        cr.setSource(pointerRimGradient(x, y, WHITE, peak));
        cr.setLineWidth(1.1);
        cr.strokePreserve();
    }
    cr.clip();
    // Add white panel lights in an alpha mask. Saturation of the mask caps their combined intensity.
    const limit = panel ? 120 / 255 : 1;
    if (panel) {
        cr.pushGroupWithContent(Cairo.Content.ALPHA);
        cr.setOperator(Cairo.Operator.ADD);
    }
    if (pointerAlpha > 0) {
        const {x, y} = pointer;
        const glowStrength = panel ? 0.75 : compact ? 0.55 : 0.65;
        const peak = (dark ? 30 : 44) / 255 * glowStrength * pointerAlpha * hoverLight;
        const glow = new Cairo.RadialGradient(x, y, 0, x, y, 160);
        for (let i = 0; i <= 32; i++) {
            const t = i / 32;
            glow.addColorStopRGBA(t, ...WHITE, peak / limit * (1 - smoothstep(t)) ** 2);
        }
        cr.setSource(glow);
        cr.paint();
    }
    const accent = accentColor(art, dark);
    for (const {x, y, age} of ripples) {
        if (age >= 1)
            continue;
        if (seam) {
            radial(cr, x, y, mix(8, 210, age), dark ? WHITE : accent, 0.26 * (1 - age) ** 2 * rippleLight, 0.56);
        } else if (panel) {
            const ringRadius = 8 + 210 * age;
            const width = 7 + 8 * age;
            const onset = clamp(age / 0.07, 0, 1);
            const peak = Math.min(limit, (dark ? 82 : 66) / 255 * onset * (1 - age) ** 2 * rippleLight);
            const extent = ringRadius + 4 * width;
            const ring = new Cairo.RadialGradient(x, y, 0, x, y, extent);
            ring.addColorStopRGBA(0, ...WHITE, peak / limit * Math.exp(-0.5 * (ringRadius / width) ** 2));
            for (let i = -16; i <= 16; i++) {
                const sigma = i / 4;
                const distance = ringRadius + sigma * width;
                if (distance > 0)
                    ring.addColorStopRGBA(distance / extent, ...WHITE, peak / limit * Math.exp(-0.5 * sigma ** 2));
            }
            cr.setSource(ring);
            cr.paint();
        }
    }
    if (seam)
        radial(cr, seam.atRight ? w - 1 : 1, h * 0.50, 38, accent, seam.alpha * 0.88);
    if (panel) {
        const lights = cr.popGroup();
        cr.setSourceRGBA(...WHITE, limit);
        cr.mask(lights);
    }
    cr.restore();
}

export const PANEL_CAUSTIC_EXTENT = 72;
let cachedPanelCaustic = null;

function cardG2Sdf(x, y, w, h, radius) {
    const qx = Math.abs(x - w / 2) - (w / 2 - radius);
    const qy = Math.abs(y - h / 2) - (h / 2 - radius);
    const u = Math.min(qx, qy);
    const v = Math.max(qx, qy);
    if (u <= 0)
        return v - radius;
    if (radius === 0)
        return Math.hypot(u, v);
    // Both halves of a drawG2RoundedRect corner fold onto the same cubic.
    // At its nearest point the displacement is perpendicular to the tangent.
    let lo = 0, hi = 1;
    let dx, dy, tx, ty;
    for (let i = 0; i < 12; i++) {
        const t = (lo + hi) / 2;
        dx = u - radius * t * (0.6 + t * (0.6 - 0.4 * t));
        dy = v - radius * (1 - 0.2 * t * t * t);
        tx = 1 + 2 * t * (1 - t);
        ty = -t * t;
        if (dx * tx + dy * ty > 0)
            lo = t;
        else
            hi = t;
    }
    return (dy * tx - dx * ty) / Math.hypot(tx, ty);
}

function renderPanelCaustic(w, h, radius) {
    const totalHeight = h + PANEL_CAUSTIC_EXTENT;
    const scale = Math.min(0.75, 512 / Math.max(w, totalHeight));
    const width = Math.max(1, Math.round(w * scale));
    const height = Math.max(1, Math.round(totalHeight * scale));
    const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, width, height);
    const tint = [186 / 255, 188 / 255, 194 / 255];
    const shade = mixColor(tint, [65 / 255, 67 / 255, 75 / 255], 0.38);
    const light = mixColor(tint, WHITE, 0.78);
    const rgb = [0, 0, 0];
    const pixelWidth = w / width;
    // Each row is symmetric, and all samples under the straight edge are identical.
    const columns = Math.min(Math.ceil(width / 2), Math.ceil(radius / pixelWidth) + 1);
    const cr = new Cairo.Context(surface);
    try {
        cr.setAntialias(Cairo.Antialias.NONE);
        for (let row = 0; row < height; row++) {
            const y = (row + 0.5) * totalHeight / height;
            if (y >= radius && y <= h - radius)
                continue;
            const lower = smoothstep((y - 0.45 * h) / (0.55 * h));
            for (let col = 0; col < columns; col++) {
                const x = (col + 0.5) * pixelWidth;
                const d = cardG2Sdf(x, y, w, h, radius);
                const outside = smoothstep((d - 0.25) / 4);
                if (outside <= 0 || d > PANEL_CAUSTIC_EXTENT)
                    continue;
                const dShadow = cardG2Sdf(x, y - 4, w, h, radius);
                const shadow = outside * (0.018 + 0.060 * lower) *
                    Math.exp(-0.5 * (Math.max(0, dShadow) / 18) ** 2);
                const transmitted = outside * lower * 0.08 * Math.exp(-0.5 * ((d - 6) / 10) ** 2);
                const focus = outside * lower * 0.16 * Math.exp(-0.5 * ((d - 3) / 5.5) ** 2);
                // Source-over weights for shade, then transmitted tint, then focused light.
                const tintWeight = transmitted * (1 - focus);
                const shadeWeight = shadow * (1 - transmitted) * (1 - focus);
                const alpha = shadeWeight + tintWeight + focus;
                for (let c = 0; c < 3; c++)
                    rgb[c] = (shade[c] * shadeWeight + tint[c] * tintWeight + light[c] * focus) / alpha;
                cr.setSourceRGBA(...rgb, alpha);
                if (col === columns - 1) {
                    cr.rectangle(col, row, width - 2 * col, 1);
                } else {
                    cr.rectangle(col, row, 1, 1);
                    cr.rectangle(width - col - 1, row, 1, 1);
                }
                cr.fill();
            }
        }
    } finally {
        cr.$dispose();
    }
    return surface;
}

function drawPanelCaustic(cr, w, h, radius) {
    if (w <= 0 || h <= 0)
        return;
    radius = clamp(radius, 0, Math.min(w, h) / 2);
    const key = [w, h, radius].join(',');
    if (key !== cachedPanelCaustic?.key)
        cachedPanelCaustic = {key, surface: renderPanelCaustic(w, h, radius)};
    const {surface} = cachedPanelCaustic;
    cr.save();
    cr.scale(w / surface.getWidth(), (h + PANEL_CAUSTIC_EXTENT) / surface.getHeight());
    cr.setSourceSurface(surface, 0, 0);
    cr.paint();
    cr.restore();
}

function setFrostedFill(cr, dark, opacity = 1) {
    if (dark)
        cr.setSourceRGBA(12 / 255, 14 / 255, 18 / 255, 0.322 * opacity);
    else
        cr.setSourceRGBA(251 / 255, 252 / 255, 1, 0.408 * opacity);
}

export function drawPlaybackCard(cr, w, h, {
    material, dark, radius, art, washStrength = 0, fullsize = true,
    rimAlpha = 1, borderless = material === 'transparent_borderless',
    causticEnabled = true, cardWashDark = 0.30, cardWashLight = 0.36,
    rimBrightness = 1, fresnelOpacity = 1, washDirection = 'bottom-up',
}) {
    const circular = !fullsize;
    if (causticEnabled && fullsize && material === 'liquid_glass' && !dark)
        drawPanelCaustic(cr, w, h, radius);
    surfaceOutline(cr, w, h, radius, circular);
    if ((art?.washSurface || art?.prevWashSurface) && washStrength > 0 && !isTransparent(material)) {
        const liquidWash = dark ? cardWashDark : cardWashLight;
        const opacity = material === 'liquid_glass'
            ? liquidWash
            : (dark ? 0.44 : 0.58) * liquidWash / (dark ? 0.30 : 0.36);
        const cardDirection = washDirection === 'bottom-up' ? false : washDirection;
        paintAlbumWash(cr, art, w, h, opacity * clamp(washStrength, 0, 1.2), cardDirection);
    } else if (art?.customWash && washStrength > 0 && !isTransparent(material)) {
        const liquidWash = dark ? cardWashDark : cardWashLight;
        const opacity = (material === 'liquid_glass' ? liquidWash
            : (dark ? 0.44 : 0.58) * liquidWash / (dark ? 0.30 : 0.36)) * clamp(washStrength, 0, 1.2);
        cr.save();
        cr.clipPreserve();
        if (washDirection === 'uniform') {
            cr.setSourceRGBA(...art.accent, opacity);
        } else {
            const topDown = washDirection === 'top-down';
            const wash = new Cairo.LinearGradient(0, 0, 0, h);
            wash.addColorStopRGBA(0, ...(topDown ? art.accent : art.dominant), topDown ? opacity : 0);
            wash.addColorStopRGBA(1, ...(topDown ? art.dominant : art.accent), topDown ? 0 : opacity);
            cr.setSource(wash);
        }
        cr.paint();
        cr.restore();
    }
    if (isTransparent(material))
        cr.setSourceRGBA(...transparentTint(art?.accent ?? FALLBACK_ACCENT, dark), dark ? 0.533 : 0.314);
    else if (material === 'liquid_glass') {
        if (dark)
            setFrostedFill(cr, dark);
        else
            cr.setSourceRGBA(251 / 255, 252 / 255, 1, 0xD8 / 255);
    } else {
        cr.setSourceRGBA(...(dark ? [32 / 255, 32 / 255, 38 / 255, 0.439] : [...WHITE, 0.847]));
    }
    cr.fill();
    if (borderless || (!fullsize && material !== 'liquid_glass') || w <= 3 || h <= 3 || rimAlpha <= 0)
        return;
    strokeFresnel(cr, w, h, radius, circular, dark, rimAlpha, 0.15, fresnelOpacity);
    surfaceOutline(cr, w, h, radius, circular);
    cr.setLineWidth(1.0);
    const rim = rimAlpha * rimBrightness;
    if (material === 'liquid_glass')
        cr.setSource(glassRimGradient(0, h, dark, rim));
    else if (material === 'acrylic')
        cr.setSourceRGBA(...WHITE, (dark ? 0.063 : 0) * rim);
    else
        cr.setSourceRGBA(...(dark ? WHITE : BLACK), (dark ? 0.212 : 0.149) * rim);
    cr.stroke();
}

function paintCoverLayer(cr, width, height, surface, opacity) {
    cr.save();
    if (surface) {
        const w = surface.getWidth();
        const h = surface.getHeight();
        const scale = Math.max(width / w, height / h);
        cr.translate((width - w * scale) / 2, (height - h * scale) / 2);
        cr.scale(scale, scale);
        cr.setSourceSurface(surface, 0, 0);
        cr.getSource().setExtend(Cairo.Extend.PAD);
        cr.paintWithAlpha(opacity);
    } else {
        const unit = Math.min(width, height) / 28;
        cr.translate(width / 2, height / 2);
        cr.scale(unit, unit);
        cr.setSourceRGBA(1, 1, 1, 0.68 * opacity);
        cr.arc(-3, 4, 2.65, 0, TAU);
        cr.fill();
        cr.arc(4, 2, 2.65, 0, TAU);
        cr.fill();
        cr.setLineWidth(1.8);
        cr.moveTo(-1, 3.9);
        cr.lineTo(-1, -5.5);
        cr.lineTo(6, -7.4);
        cr.lineTo(6, 2);
        cr.stroke();
    }
    cr.restore();
}

function paintCoverLayers(cr, width, height, previous, current, fade) {
    if (previous === current || fade >= 1) {
        paintCoverLayer(cr, width, height, current, 1);
        return;
    }
    paintCoverLayer(cr, width, height, previous, 1 - fade);
    if (fade > 0)
        paintCoverLayer(cr, width, height, current, fade);
}

export function snapshotArtwork(previous, current, fade) {
    const from = previous?.surface ?? null;
    const to = current?.surface ?? null;
    if (fade >= 1 || from === to)
        return current;
    if (fade <= 0)
        return previous;
    // An interrupted fade starts the next one from the visible, center-cropped image.
    const size = Math.max(from?.getWidth() ?? 0, from?.getHeight() ?? 0,
        to?.getWidth() ?? 0, to?.getHeight() ?? 0);
    const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, size, size);
    const cr = new Cairo.Context(surface);
    try {
        paintCoverLayers(cr, size, size, from, to, fade);
    } finally {
        cr.$dispose();
    }
    return {surface};
}

export function drawCover(cr, width, height, art, cornerRadius, discAngle = null,
    {material, dark = true, compact = false, pointer, rimBrightness = 1, fresnelOpacity = 1, hoverLight = 1} = {}) {
    const disc = discAngle !== null;
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.min(cx, cy) - 0.5;
    if (radius <= 0)
        return;
    cr.save();
    if (!disc && material !== 'transparent_borderless')
        strokeFresnel(cr, width, height, cornerRadius, true, dark, 1, 0.15, fresnelOpacity);
    if (disc)
        cr.arc(cx, cy, radius, 0, TAU);
    else
        roundRect(cr, 0, 0, width, height, cornerRadius);
    cr.clip();
    const [r, g, b] = art?.dominant ?? FALLBACK_PALETTE.dominant;
    const background = new Cairo.LinearGradient(0, 0, width, height);
    background.addColorStopRGB(0, r * 0.55, g * 0.55, b * 0.55);
    background.addColorStopRGB(1, r * 0.23, g * 0.23, b * 0.23);
    cr.setSource(background);
    cr.paint();
    if (disc) {
        cr.save();
        cr.translate(cx, cy);
        cr.rotate(discAngle * Math.PI / 180);
        cr.translate(-cx, -cy);
    }
    paintCoverLayers(cr, width, height, art?.prevSurface ?? null, art?.surface ?? null, art?.artFade ?? 1);
    if (disc)
        cr.restore();
    const strokeWidth = material === 'liquid_glass' ? 1.35 : 1.2;
    const inset = strokeWidth / 2;
    if (disc)
        cr.arc(cx, cy, Math.max(0, radius - inset), 0, TAU);
    else
        roundRect(cr, inset, inset,
            Math.max(0, width - strokeWidth), Math.max(0, height - strokeWidth), cornerRadius);
    cr.setLineWidth(strokeWidth);
    const rimColor = compact && width > 32 ? tintedRimColor(art) : WHITE;
    if (material === 'liquid_glass' && (disc || !compact || width <= 32))
        cr.setSource(glassRimGradient(0, height, dark, rimBrightness));
    else
        cr.setSource(diagonalRimGradient(width, height, dark, rimBrightness, rimColor));
    if (pointer?.alpha > 0) {
        cr.strokePreserve();
        const peak = (dark ? 190 : 210) / 255 * pointer.alpha * hoverLight;
        cr.setSource(pointerRimGradient(pointer.x, pointer.y, rimColor, peak));
        cr.setLineWidth(1.25);
    }
    cr.stroke();
    cr.restore();
}

export function drawButtonLight(cr, width, height, pointer, dark, art, hoverLight = 1) {
    if (!pointer || pointer.alpha <= 0)
        return;
    roundRect(cr, 0, 0, width, height, Math.min(width, height) / 2);
    cr.clip();
    radial(cr, pointer.x, pointer.y, 60, dark ? WHITE : accentColor(art, dark), pointer.alpha * 0.16 * hoverLight);
}

function triangleCorners(vertices) {
    return vertices.map(([x, y, trim], i) => {
        const toward = ([px, py]) => {
            const t = trim / Math.hypot(px - x, py - y);
            return [mix(x, px, t), mix(y, py, t)];
        };
        const [ax, ay] = toward(vertices[(i + 2) % 3]);
        const [bx, by] = toward(vertices[(i + 1) % 3]);
        // Express the quadratic through the grid vertex as a Cairo cubic.
        return {
            start: [ax, ay],
            curve: [mix(ax, x, 2 / 3), mix(ay, y, 2 / 3), mix(bx, x, 2 / 3), mix(by, y, 2 / 3), bx, by],
        };
    });
}

export const TRANSPORT_GLYPH_HEIGHT = 20.5;
const TRANSPORT_GRID_SCALE = TRANSPORT_GLYPH_HEIGHT / 18;
const PLAY_TRIANGLE = triangleCorners([[5, 2, 2.8], [20, 11, 2.8], [5, 20, 2.8]]);
const NEXT_TRIANGLE = triangleCorners([[3, 3, 1.8], [16, 11, 2.8], [3, 19, 1.8]]);

function transportBar(cr, x, y, width, height) {
    // The three-unit skip bar limits the horizontal radius to half its width.
    const radius = 1.8;
    const xScale = Math.min(1, width / (2 * radius));
    cr.save();
    cr.translate(x, y);
    cr.scale(xScale, 1);
    roundRect(cr, 0, 0, width / xScale, height, radius);
    cr.restore();
}

function transportPath(cr, direction, playing) {
    cr.save();
    cr.scale(TRANSPORT_GRID_SCALE, TRANSPORT_GRID_SCALE);
    if (direction)
        cr.scale(direction, 1);
    cr.translate(-11, -11);
    if (direction) {
        transportBar(cr, 17, 3, 3, 16);
    } else if (playing) {
        transportBar(cr, 4, 2, 5, 18);
        transportBar(cr, 13, 2, 5, 18);
    }
    if (direction || !playing) {
        const corners = direction ? NEXT_TRIANGLE : PLAY_TRIANGLE;
        cr.moveTo(...corners[0].start);
        for (const {start, curve} of corners) {
            cr.lineTo(...start);
            cr.curveTo(...curve);
        }
        cr.closePath();
    }
    cr.restore();
}

function setTransportIncidentSource(cr, x, y, color, peak, dark) {
    if (x === 0 && y === 0) {
        cr.setSourceRGBA(...color, peak);
        return;
    }
    const rim = new Cairo.LinearGradient(-x, -y, x, y);
    rim.addColorStopRGBA(0, ...color, 0);
    rim.addColorStopRGBA(0.45, ...color, dark ? 0 : 0.18 * peak);
    rim.addColorStopRGBA(0.72, ...color, (dark ? 0.22 : 0.58) * peak);
    rim.addColorStopRGBA(1, ...color, peak);
    cr.setSource(rim);
}

function strokeTransportIncident(cr, incident, dark, direction, playing) {
    if (!incident)
        return;
    const {dx, dy, color, strength, reveal = 0, intensity = 1} = incident;
    const d = Math.hypot(dx, dy);
    const falloff = smoothstep(1 - d / 120);
    if (falloff === 0)
        return;
    const ux = d > 0 ? dx / d : 0;
    const uy = d > 0 ? dy / d : 0;
    const x = ux * TRANSPORT_GLYPH_HEIGHT / 2;
    const y = uy * TRANSPORT_GLYPH_HEIGHT / 2;
    if (strength > 0.001) {
        const incidentStrength = falloff * strength * 0.18 * intensity;
        for (const [width, level] of [[5.0, dark ? 24 : 8], [2.4, dark ? 60 : 24]]) {
            setTransportIncidentSource(cr, x, y, color, level / 255 * incidentStrength, dark);
            cr.setLineWidth(width);
            cr.strokePreserve();
        }
    }
    const reflectionStrength = Math.max(strength, reveal) * intensity;
    if (dark || reflectionStrength <= 0.001)
        return;
    cr.newPath();
    for (const [offset, width, level] of [[-2.6, 4.5, 38], [-1.8, 1.6, 90]]) {
        cr.save();
        cr.translate(ux * offset, uy * offset);
        transportPath(cr, direction, playing);
        const peak = level / 255 * falloff * reflectionStrength * 0.65;
        setTransportIncidentSource(cr, -x, -y, color, peak, false);
        cr.setLineWidth(width);
        cr.stroke();
        cr.restore();
    }
}

function drawCompactTransportGlyph(cr, width, height, state) {
    const {direction, playing, dark, hover, pressed, capable} = state;
    if (hover || pressed) {
        cr.arc(width / 2, height / 2, 10.5, 0, TAU);
        cr.setSourceRGBA(dark ? 1 : 0, dark ? 1 : 0, dark ? 1 : 0, dark ? 0.16 : 0.10);
        cr.fill();
    }
    const scale = 12 / TRANSPORT_GLYPH_HEIGHT;
    cr.translate(width / 2, height / 2);
    cr.scale(scale, scale);
    cr.setLineWidth(1.4 / scale);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    transportPath(cr, direction, playing);
    const ink = dark ? WHITE : [0.12, 0.13, 0.16];
    cr.setSourceRGBA(...ink, capable ? 0.92 : 0.38);
    cr.stroke();
}

export function drawTransportGlyph(cr, width, height, state) {
    const {direction, playing, dark, hover, pressed, capable} = state;
    if (state.compact) {
        drawCompactTransportGlyph(cr, width, height, state);
        return;
    }
    const prominence = capable ? 1 : 0.55;
    cr.translate(width / 2, height / 2);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    cr.setLineCap(Cairo.LineCap.ROUND);
    const rgb = dark ? WHITE : [30 / 255, 32 / 255, 38 / 255];
    const halfHeight = (direction ? 8 : 9) * TRANSPORT_GRID_SCALE;
    const active = hover || pressed;
    cr.save();
    cr.translate(0, 1.5);
    transportPath(cr, direction, playing);
    cr.setSourceRGBA(0, 0, 0, dark ? 0.24 : 0.12);
    cr.fill();
    cr.restore();
    transportPath(cr, direction, playing);
    setFrostedFill(cr, dark, prominence);
    cr.fillPreserve();
    cr.setSourceRGBA(...WHITE, (dark ? 0.52 : 0.36) * prominence);
    cr.fillPreserve();
    const frost = new Cairo.LinearGradient(0, -halfHeight, 0, halfHeight);
    frost.addColorStopRGBA(0, ...rgb, (active ? 0.84 : 0.66) * prominence);
    frost.addColorStopRGBA(1, ...rgb, (active ? 0.72 : 0.54) * prominence);
    cr.setSource(frost);
    cr.fillPreserve();
    const minAlpha = dark ? 96 / 255 : 112 / 255;
    cr.setSource(glassRimGradient(-halfHeight, halfHeight, dark, prominence, minAlpha, 24 / 255));
    cr.setLineWidth(0.9);
    cr.strokePreserve();
    strokeTransportIncident(cr, state.incident, dark, direction, playing);
    cr.newPath();
}

const TITLE_FONT = Pango.FontDescription.from_string('Adwaita Sans, Cantarell, Sans Bold');
const ARTIST_FONT = Pango.FontDescription.from_string('Adwaita Sans, Cantarell, Sans');
TITLE_FONT.set_absolute_size(16 * Pango.SCALE);
ARTIST_FONT.set_absolute_size(13 * Pango.SCALE);

export function drawTrackLine(cr, width, height, text, artist, dark, fontSize = artist ? 13 : 16) {
    if (!text)
        return;
    const layout = PangoCairo.create_layout(cr);
    layout.set_width(Math.round(width * Pango.SCALE));
    layout.set_ellipsize(Pango.EllipsizeMode.END);
    layout.set_single_paragraph_mode(true);
    layout.set_auto_dir(false);
    layout.set_alignment(Pango.Alignment.LEFT);
    const font = artist ? ARTIST_FONT : TITLE_FONT;
    font.set_absolute_size(fontSize * Pango.SCALE);
    layout.set_font_description(font);
    layout.set_text(text, -1);
    const [, textHeight] = layout.get_pixel_size();
    const rgb = dark ? WHITE : BLACK;
    const clipPadding = 2;
    const clipWidth = width + 2 * clipPadding;
    const fadeStop = Math.min(22 / clipWidth, 0.5);
    const mask = new Cairo.LinearGradient(-clipPadding, 0, width + clipPadding, 0);
    mask.addColorStopRGBA(0, ...rgb, 0);
    mask.addColorStopRGBA(fadeStop, ...rgb, 1);
    mask.addColorStopRGBA(1 - fadeStop, ...rgb, 1);
    mask.addColorStopRGBA(1, ...rgb, 0);
    cr.save();
    cr.rectangle(-clipPadding, -clipPadding, clipWidth, height + 2 * clipPadding);
    cr.clip();
    cr.setSource(mask);
    cr.moveTo(0, Math.round((height - textHeight) / 2));
    PangoCairo.show_layout(cr, layout);
    cr.restore();
}

const SPINDLE_TAIL_LENGTH = 110;
const COMET_BLOOM_SPREAD = 10;
export const PROGRESS_INSET = COMET_BLOOM_SPREAD;
export const PROGRESS_TRACK_HEIGHT = 4.8;

function drawSpindleComet(cr, head, center, length, motion, accent, strength) {
    const tail = head - length;
    const spread = COMET_BLOOM_SPREAD;
    const split = Math.round(head);
    const bloomAlpha = 0.42 * strength;
    // Stretch the bloom behind the head and keep its leading falloff circular.
    cr.save();
    cr.rectangle(tail, center - spread, split - tail, 2 * spread);
    cr.clip();
    cr.translate(head, center);
    cr.scale(length / spread, 1);
    radial(cr, 0, 0, spread, accent, bloomAlpha);
    cr.restore();
    cr.save();
    cr.rectangle(split, center - spread, head + spread - split, 2 * spread);
    cr.clip();
    radial(cr, head, center, spread, accent, bloomAlpha);
    cr.restore();
    const halfTail = 0.75 * strength;
    const halfHead = 3.25 * strength;
    const shoulder = head - halfHead;
    const bodyWidth = shoulder - tail;
    cr.save();
    cr.moveTo(tail, center - halfTail);
    cr.curveTo(tail + bodyWidth / 3, center - halfTail,
        shoulder - bodyWidth / 3, center - halfHead, shoulder, center - halfHead);
    cr.arc(shoulder, center, halfHead, -Math.PI / 2, Math.PI / 2);
    cr.curveTo(shoulder - bodyWidth / 3, center + halfHead,
        tail + bodyWidth / 3, center + halfTail, tail, center + halfTail);
    cr.closePath();
    cr.clip();
    const body = new Cairo.LinearGradient(tail, 0, head, 0);
    const tip = accent.map(channel => mix(channel, 1, 0.30));
    body.addColorStopRGBA(0, ...accent, 0);
    body.addColorStopRGBA(0.55, ...accent, 0.42 * strength);
    body.addColorStopRGBA(1, ...tip, 0.85 * strength);
    cr.setSource(body);
    cr.paint();
    const threadColor = accent.map(channel => mix(channel, 1, 0.72));
    const thread = new Cairo.LinearGradient(tail, 0, head, 0);
    thread.addColorStopRGBA(0, ...threadColor, 0);
    thread.addColorStopRGBA(0.50, ...threadColor, 0.42 * strength);
    thread.addColorStopRGBA(0.87, ...threadColor, 0.72 * strength);
    thread.addColorStopRGBA(1, ...threadColor, 0.60 * strength);
    cr.setSource(thread);
    cr.setLineWidth(0.85);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    for (let strand = 0; strand < 3; strand++) {
        const phase = motion.phase + strand * TAU / 3;
        cr.moveTo(tail, center);
        for (let index = 1; index <= 36; index++) {
            const t = index / 36;
            const x = tail + bodyWidth * t;
            // The cubic profile gives the strands more room as the body widens.
            const amplitude = mix(halfTail, halfHead, smoothstep(t)) * 0.68 * motion.aperture;
            const wave = Math.sin(3 * TAU * (shoulder - x) / SPINDLE_TAIL_LENGTH + phase);
            cr.lineTo(x, center + wave * amplitude * smoothstep((1 - t) * 5));
        }
        cr.stroke();
    }
    const core = new Cairo.LinearGradient(tail, 0, head, 0);
    core.addColorStopRGBA(0, ...WHITE, 0);
    core.addColorStopRGBA(0.45, ...WHITE, 0.04 * strength);
    core.addColorStopRGBA(0.78, ...WHITE, 0.36 * strength);
    core.addColorStopRGBA(0.96, ...WHITE, 0.88 * strength);
    core.addColorStopRGBA(1, ...WHITE, 0.88 * strength);
    const coreMask = new Cairo.LinearGradient(0, center - halfHead, 0, center + halfHead);
    coreMask.addColorStopRGBA(0, ...WHITE, 0);
    coreMask.addColorStopRGBA(0.5, ...WHITE, 1);
    coreMask.addColorStopRGBA(1, ...WHITE, 0);
    cr.setSource(core);
    cr.mask(coreMask);
    cr.restore();
}

export function cometVividColor(art, dark, played) {
    return cometPalette(art?.accent ?? FALLBACK_ACCENT, dark, played).vivid;
}

function cometPalette(accent, dark, played) {
    const headReveal = smoothstep((played - 10) / 66);
    const value = Math.max(...accent);
    const min = Math.min(...accent);
    const chroma = value - min;
    const saturation = value > 0 ? chroma / value : 0;
    // Use hue zero when an achromatic accent gains saturation in the dark ramp.
    const hue = chroma > 0 ? accent.map(channel => (channel - min) / chroma) : [1, 0, 0];
    const tone = (s, v) => hue.map(channel => v * (1 - s * (1 - channel)));
    if (!dark) {
        const lightTone = (scale, floor, v) =>
            tone(saturation < floor ? saturation : Math.max(floor, scale * saturation), v);
        const cleanStart = lightTone(0.96, 0.42, 0.72);
        const vivid = lightTone(0.94, 0.42, 0.72 + 0.06 * headReveal);
        const soft = lightTone(0.88, 0.38, 0.72 + 0.14 * headReveal);
        const head = lightTone(0.80, 0.32, 0.72 + 0.22 * headReveal);
        return {cleanStart, vivid, soft, bright: head, head};
    }
    const lowSaturation = saturation < 0.38;
    const cleanStart = lowSaturation
        ? tone(clamp(1.10 * saturation + 0.08, 0.30, 0.52), clamp(value + 0.08, 0.58, 0.76))
        : tone(clamp(1.04 * saturation, 0.48, 0.76), clamp(value + 0.04, 0.62, 0.88));
    const vividSaturation = saturation < 0.40
        ? clamp(1.30 * saturation + 0.14, 0.44, 0.78)
        : clamp(1.18 * saturation + 0.06, 0.58, 0.92);
    const vivid = tone(vividSaturation, clamp(value + 0.12 + 0.08 * headReveal, 0.72, 0.96));
    const softSaturation = lowSaturation
        ? clamp(0.78 * saturation + 0.08, 0.25, 0.42)
        : clamp(0.52 * saturation, 0.32, 0.56);
    const soft = mixColor(tone(softSaturation, mix(0.82, 0.92, headReveal)), WHITE, 0.08 + 0.06 * headReveal);
    const head = mixColor(soft, WHITE, 0.30 * headReveal);
    return {cleanStart, vivid, soft, bright: head, head};
}

let cachedWake = null;

export function disposeRendererCaches() {
    cachedPanelCaustic?.surface.finish?.();
    cachedWake?.surface.finish?.();
    cachedPanelCaustic = null;
    cachedWake = null;
}

// Stock GJS exposes Cairo drawing operations only. Most pixels survive a
// phase change, so copy the last image and replace just the changed BGRA runs.
function copyWakePixels(surface, data, previous) {
    const width = surface.getWidth();
    const height = surface.getHeight();
    const pixels = new Uint32Array(data.buffer, data.byteOffset, data.length / 4);
    const previousPixels = previous?.pixels;
    const cr = new Cairo.Context(surface);
    try {
        cr.setAntialias(Cairo.Antialias.NONE);
        cr.setOperator(Cairo.Operator.SOURCE);
        if (previousPixels) {
            cr.setSourceSurface(previous.surface, 0, 0);
            cr.paint();
        }
        for (let y = 0; y < height; y++) {
            const row = y * width;
            for (let x = 0; x < width;) {
                const start = x++;
                const pixel = pixels[row + start];
                if (pixel === (previousPixels?.[row + start] ?? 0))
                    continue;
                while (x < width && pixels[row + x] === pixel)
                    x++;
                const i = (row + start) * 4;
                const a = data[i + 3];
                const divisor = a || 1;
                cr.setSourceRGBA(data[i + 2] / divisor, data[i + 1] / divisor, data[i] / divisor, a / 255);
                cr.rectangle(start, y, x - start, 1);
                cr.fill();
            }
        }
    } finally {
        cr.$dispose();
    }
    return pixels;
}

function renderCometWakeSurface({trail, revealRatio, rotation, aperture, extension, palette, dark, thickness, opacity}) {
    const {vivid, bright} = palette;
    const key = [dark, thickness, Math.round(trail), Math.round(revealRatio * trail * 2),
        dark ? Math.round(rotation * 40) : 0, Math.round(extension * 100), Math.round(aperture * 100),
        ...vivid.map(c => Math.round(c * 255)), ...bright.map(c => Math.round(c * 255)),
        Math.round(opacity * 255)].join(',');
    if (key === cachedWake?.key)
        return cachedWake.surface;
    const W = 192, H = 72, halfH = 36;
    const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, W, H);
    const mapped = typeof surface.getData === 'function' && typeof surface.markDirty === 'function';
    surface.flush();
    const data = mapped ? surface.getData() : new Uint8Array(W * H * 4);
    const halfThickness = thickness / 2;
    const feather = Math.min(0.30, (11 + 18 * (1 - revealRatio)) / Math.max(24, trail));
    const fiberLength = trail * 0.72 * extension;
    const wakeColor = amount => vivid.map((channel, i) => mix(channel, bright[i], amount));
    const fiberColor = wakeColor(0.78);
    const strandY = new Float64Array(3);
    const strandLight = new Float64Array(3);
    const strandBehind = new Float64Array(3);
    // A column shares both Gaussian widths and all three helix projections.
    for (let x = 0; x < W; x++) {
        const u = (x + 0.5) / W;
        const distanceFromHead = 1 - u;
        if (distanceFromHead >= revealRatio)
            continue;
        const distance = distanceFromHead * trail;
        const reveal = smoothstep((revealRatio - distanceFromHead) / feather);
        const alongCore = Math.max(0, 1 - distanceFromHead / 0.84);
        const haloPeak = (dark ? 0.38 : 0.52) * smoothstep(u) ** 0.64 * smoothstep(distanceFromHead / 0.030);
        const corePeak = (dark ? 0.88 : 0.92) * smoothstep(alongCore) ** 0.50 * smoothstep((1 - alongCore) / 0.018);
        const sigmaHalo = 1.15 + aperture * (11.8 - 1.15) * distanceFromHead ** 0.72;
        const sigmaCore = 0.72 + aperture * (4.8 - 0.72) * (1 - alongCore) ** 0.72;
        const color = wakeColor(clamp(0.06 + 0.44 * u ** 2.2, 0, 0.54));
        const strands = dark && distance < fiberLength ? 3 : 0;
        const lineWidth = 0.55 + 0.012 * distance;
        let envelope = 0;
        if (strands) {
            const along = distance / fiberLength;
            envelope = smoothstep(1 - along) * smoothstep(distance / 1.2);
            const radius = halfThickness * smoothstep(distance / 6) + distance * 0.13 * aperture;
            for (let s = 0; s < strands; s++) {
                const theta = rotation + s * TAU / 3 + along * 0.9;
                const depth = Math.cos(theta);
                strandY[s] = radius * Math.sin(theta);
                strandLight[s] = 0.62 + 0.38 * (depth * 0.5 + 0.5);
                strandBehind[s] = Math.max(0, -depth);
            }
        }
        for (let y = 0; y < H; y++) {
            const dy = y + 0.5 - halfH;
            const lobes = haloPeak * Math.exp(-0.5 * (dy / sigmaHalo) ** 2) +
                corePeak * Math.exp(-0.5 * (dy / sigmaCore) ** 2);
            let alphaFibers = 0;
            const trackCoverage = 1 - smoothstep((Math.abs(dy) - halfThickness) / lineWidth);
            for (let s = 0; s < strands; s++) {
                const delta = (dy - strandY[s]) / lineWidth;
                const occlusion = 1 - strandBehind[s] * trackCoverage;
                alphaFibers += envelope * clamp(0.48 * strandLight[s] * occlusion * Math.exp(-0.5 * delta * delta), 0, 0.82);
            }
            const sum = lobes + alphaFibers;
            const totalAlpha = clamp(sum * reveal * opacity, 0, 1);
            const a = Math.round(255 * totalAlpha);
            if (!a)
                continue;
            const scale = 255 * totalAlpha / sum;
            const idx = (y * W + x) * 4;
            data[idx] = Math.round((color[2] * lobes + fiberColor[2] * alphaFibers) * scale);
            data[idx + 1] = Math.round((color[1] * lobes + fiberColor[1] * alphaFibers) * scale);
            data[idx + 2] = Math.round((color[0] * lobes + fiberColor[0] * alphaFibers) * scale);
            data[idx + 3] = a;
        }
    }
    let pixels = null;
    if (mapped)
        surface.markDirty();
    else
        pixels = copyWakePixels(surface, data, cachedWake);
    cachedWake = {key, surface, pixels};
    return surface;
}

const cometRevealParents = new WeakMap();

function cometPopupReveal(cr) {
    const area = drawingAreas.get(cr);
    const parent = area?.get_parent();
    if (!parent)
        return 1;
    const previous = cometRevealParents.get(area);
    if (previous !== parent) {
        previous?.disconnectObject(area);
        // Paused progress needs a repaint when the popup controls fade in or out.
        parent.connectObject('notify::opacity', () => area.queue_repaint(), area);
        cometRevealParents.set(area, parent);
    }
    return parent.opacity / 255;
}

function drawCometSpecular(cr, start, head, center, fill, reveal, palette, dark, thickness) {
    const peak = (dark ? 0.690 : 0.580) * (0.30 + 0.70 * reveal) *
        (0.20 + 0.80 * smoothstep((fill - 8) / 72));
    cr.save();
    paintProgressFill(cr, start, center, fill, thickness);
    const fade = clamp(1 - 112 / fill, 0, 1);
    const shine = new Cairo.LinearGradient(start, 0, head, 0);
    shine.addColorStopRGBA(0, ...palette.bright, 0);
    if (fade > 0)
        shine.addColorStopRGBA(fade, ...palette.bright, 0);
    shine.addColorStopRGBA(mix(fade, 1, 0.38), ...palette.bright, peak * 0.10);
    shine.addColorStopRGBA(mix(fade, 1, 0.72), ...palette.bright, peak * 0.38);
    shine.addColorStopRGBA(mix(fade, 1, 0.90), ...palette.bright, peak * 0.72);
    shine.addColorStopRGBA(1, ...palette.bright, peak);
    cr.setSource(shine);
    cr.setLineWidth(0.9);
    cr.stroke();
    cr.restore();
}

function drawComet(cr, start, head, center, fill, barWidth, motion, accent, strength,
    dark = true, thickness = PROGRESS_TRACK_HEIGHT, cometTail = 190, cometGlow = 1) {
    const trail = clamp(barWidth * 0.62, Math.min(84, cometTail), cometTail);
    const span = Math.min(fill, trail);
    const revealRatio = span / trail;
    const trailReveal = smootherstep(revealRatio);
    const palette = cometPalette(accent, dark, fill);
    const wakeOpacity = motion.wakeOpacity ?? strength;
    const wakeStrength = wakeOpacity * smootherstep(span / 14) *
        (dark ? 0.82 : 0.46) * (0.08 + 0.92 * trailReveal) * cometGlow;
    cr.save();
    cr.setAntialias(Cairo.Antialias.BEST);
    paintProgressFill(cr, start, center, fill, thickness);
    const gradient = new Cairo.LinearGradient(start, 0, head, 0);
    gradient.addColorStopRGBA(0, ...palette.cleanStart, 1);
    gradient.addColorStopRGBA(dark ? 0.58 : 0.52, ...palette.vivid, 1);
    gradient.addColorStopRGBA(0.88, ...palette.soft, 1);
    gradient.addColorStopRGBA(1, ...palette.head, 1);
    cr.setSource(gradient);
    cr.fill();
    cr.restore();
    if (wakeStrength > 0.003) {
        const breath = 0.5 - 0.5 * Math.cos(TAU * (motion.breathTime ?? 0) / 3.6);
        const wakeSurface = renderCometWakeSurface({
            trail, revealRatio, rotation: motion.phase, extension: smootherstep(strength),
            aperture: motion.aperture * (0.94 + 0.06 * breath),
            opacity: wakeStrength * (0.88 + 0.12 * breath), palette, dark, thickness,
        });
        const height = wakeSurface.getHeight();
        cr.save();
        cr.rectangle(start, center - height / 2, fill, height);
        cr.clip();
        cr.translate(head - trail, center - height / 2);
        cr.scale(trail / wakeSurface.getWidth(), 1);
        cr.setSourceSurface(wakeSurface, 0, 0);
        cr.getSource().setFilter(Cairo.Filter.BILINEAR);
        cr.paint();
        cr.restore();
    }
    const reveal = cometPopupReveal(cr);
    drawCometSpecular(cr, start, head, center, fill, reveal, palette, dark, thickness);
}

function paintProgressFill(cr, start, center, fill, thickness) {
    roundRect(cr, start, center - thickness / 2, fill, thickness, Math.min(3, thickness / 2));
}

function drawWave(cr, start, head, center, motion, accent) {
    const fill = head - start;
    const amplitude = 2.7;
    const waves = Math.max(1.2, fill / 34);
    const steps = Math.max(12, Math.ceil(fill / 2.5));
    const tip = accent.map(channel => mix(channel, 1, 0.42));
    cr.save();
    cr.newPath();
    cr.moveTo(start, center);
    for (let index = 1; index <= steps; index++) {
        const t = index / steps;
        const x = start + fill * t;
        // Pinch the wave at both ends so it meets the track and the glowing head.
        const envelope = Math.sin(t * Math.PI);
        const y = center + Math.sin(waves * TAU * t + motion.phase) * amplitude * envelope;
        cr.lineTo(x, y);
    }
    const stroke = new Cairo.LinearGradient(start, 0, head, 0);
    stroke.addColorStopRGBA(0, ...accent, 0.05);
    stroke.addColorStopRGBA(0.35, ...accent, 0.72);
    stroke.addColorStopRGBA(0.82, ...tip, 0.95);
    stroke.addColorStopRGBA(1, ...WHITE, 0.95);
    cr.setSource(stroke);
    cr.setLineWidth(2.35);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    cr.stroke();
    radial(cr, head, center, 11, tip, 0.62);
    radial(cr, head, center, 4.5, WHITE, 0.55);
    cr.restore();
}

function drawPulse(cr, start, head, center, fill, thickness, motion, accent, tip) {
    paintProgressFill(cr, start, center, fill, thickness);
    const gradient = new Cairo.LinearGradient(start, 0, head, 0);
    gradient.addColorStopRGBA(0, ...accent, 0.42);
    gradient.addColorStopRGBA(0.72, ...accent, 0.78);
    gradient.addColorStopRGBA(1, ...tip, 0.96);
    cr.setSource(gradient);
    cr.fill();
    const breath = 0.5 + 0.5 * Math.sin(motion.phase * 2);
    radial(cr, head, center, mix(8, 17, breath), tip, mix(0.16, 0.48, breath));
    radial(cr, head, center, mix(3.2, 5.4, breath), WHITE, mix(0.28, 0.7, breath));
}

function drawShimmer(cr, start, head, center, fill, thickness, motion, accent, tip) {
    cr.save();
    paintProgressFill(cr, start, center, fill, thickness);
    const glass = new Cairo.LinearGradient(start, 0, head, 0);
    glass.addColorStopRGBA(0, ...accent, 0.30);
    glass.addColorStopRGBA(0.55, ...accent, 0.48);
    glass.addColorStopRGBA(1, ...tip, 0.62);
    cr.setSource(glass);
    cr.fillPreserve();
    cr.clip();
    const band = Math.min(36, Math.max(14, fill * 0.28));
    const sweep = motion.phase / TAU;
    const x = start - band + sweep * (fill + band);
    const shine = new Cairo.LinearGradient(x, 0, x + band, 0);
    shine.addColorStopRGBA(0, ...WHITE, 0);
    shine.addColorStopRGBA(0.42, ...WHITE, 0.16);
    shine.addColorStopRGBA(0.5, ...WHITE, 0.72);
    shine.addColorStopRGBA(0.58, ...WHITE, 0.16);
    shine.addColorStopRGBA(1, ...WHITE, 0);
    cr.setSource(shine);
    cr.paint();
    cr.restore();
}

function drawMinimal(cr, start, head, center, fill, thickness, accent, tip) {
    paintProgressFill(cr, start, center, fill, thickness);
    const gradient = new Cairo.LinearGradient(start, 0, head, 0);
    gradient.addColorStopRGBA(0, ...accent, 0.55);
    gradient.addColorStopRGBA(0.7, ...accent, 0.86);
    gradient.addColorStopRGBA(1, ...tip, 1);
    cr.setSource(gradient);
    cr.fill();
    paintProgressFill(cr, start, center, fill, thickness);
    const edge = new Cairo.LinearGradient(0, center - thickness / 2, 0, center + thickness / 2);
    edge.addColorStopRGBA(0, ...WHITE, 0.62);
    edge.addColorStopRGBA(0.42, ...WHITE, 0.08);
    edge.addColorStopRGBA(1, ...WHITE, 0);
    cr.setSource(edge);
    cr.setLineWidth(0.7);
    cr.stroke();
}

export function drawProgress(cr, width, height, motion, dark, art, style = 'comet',
    thickness = PROGRESS_TRACK_HEIGHT, {cometTail = 190, cometGlow = 1} = {}) {
    const accent = accentColor(art, dark);
    const start = PROGRESS_INSET;
    const length = Math.max(0, width - start * 2);
    const center = height / 2;
    const head = start + motion.position * length;
    const fill = head - start;
    const preset = style || 'comet';
    if (length < thickness)
        return;
    roundRect(cr, start, center - thickness / 2, length, thickness, Math.min(3, thickness / 2));
    cr.setSourceRGBA(...(dark ? WHITE : BLACK), (dark ? 0x34 : 0x24) / 255);
    cr.fill();
    if (fill < 0.5)
        return;
    const tip = accent.map(channel => mix(channel, 1, 0.24));
    if (preset === 'wave' && fill > 2 && height >= 8) {
        drawWave(cr, start, head, center, motion, accent);
        return;
    }
    if (preset === 'pulse') {
        drawPulse(cr, start, head, center, fill, thickness, motion, accent, tip);
        return;
    }
    if (preset === 'shimmer') {
        drawShimmer(cr, start, head, center, fill, thickness, motion, accent, tip);
        return;
    }
    if (preset === 'minimal') {
        drawMinimal(cr, start, head, center, fill, thickness, accent, tip);
        return;
    }
    const visibility = clamp(motion.visibility ?? 0, 0, 1);
    if (preset === 'spindle') {
        const cometLength = fill > 2 && height >= 8 ? Math.min(fill, SPINDLE_TAIL_LENGTH) : 0;
        const cometStrength = smoothstep(cometLength / 16) * visibility;
        paintProgressFill(cr, start, center, fill, thickness);
        const gradient = new Cairo.LinearGradient(start, 0, head, 0);
        gradient.addColorStopRGBA(0, ...accent, 0.45);
        if (cometLength) {
            // Let the wider comet body define the tip of the active fill.
            const tail = 1 - cometLength / fill;
            gradient.addColorStopRGBA(tail, ...accent, mix(0.45, 0.74, tail));
            gradient.addColorStopRGBA(1, ...tip, mix(1, 0.26, cometStrength));
        } else {
            gradient.addColorStopRGBA(0.65, ...accent, 0.74);
            gradient.addColorStopRGBA(1, ...tip, 1);
        }
        cr.setSource(gradient);
        cr.fill();
        if (cometStrength > 0.003)
            drawSpindleComet(cr, head, center, cometLength, motion, accent, cometStrength * cometGlow);
        else if (!cometLength && visibility > 0.003)
            radial(cr, head, center, 6, tip, 0.22 * clamp(fill / 6, 0, 1) * visibility);
        return;
    }
    drawComet(cr, start, head, center, fill, length, motion, art?.accent ?? FALLBACK_ACCENT,
        visibility, dark, thickness, cometTail, cometGlow);
}