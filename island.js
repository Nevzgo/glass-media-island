import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {
    clamp, cosineEase, mix, popupProgress, smoothstep, smootherstep, Spring1D, substep,
    CometTrailMotion, DiscMotion, SeekFeedbackMotion,
    CLOSE_SPEED_MULTIPLIER, compactWidth, PaletteCrossfade,
} from './physics.js';
import {ArtworkCache, MprisManager} from './mpris.js';
import {LyricsPane} from './lyrics.js';
import {CavaVisualizer} from './cava.js';
import {
    blendWashSurfaces, canvas, cometVividColor, disposeRendererCaches, drawButtonLight, drawCover,
    drawIslandBorder, drawMaterial, drawPlaybackCard, drawProgress, drawSurfaceLight, drawTrackLine,
    drawTransportGlyph,
    PROGRESS_INSET, PROGRESS_TRACK_HEIGHT, drawSpectrum, PANEL_CAUSTIC_EXTENT, RoundedBackdrop,
    snapshotArtwork, squircleRadius,
} from './renderer.js';

const TAU = 2 * Math.PI;
const PILL_HEIGHT = 28;
const PILL_MIN_WIDTH = 140;
const PILL_ART_SIZE = 18;
const PILL_ART_RADIUS = clamp(PILL_ART_SIZE * 0.29, 5, 10);
const PILL_ART_INSET = 6;
const PILL_TEXT_X = PILL_ART_INSET + PILL_ART_SIZE + 7;
const PILL_SPECTRUM_WIDTH = 32;
const PILL_RIGHT_PADDING = 8;
const VINYL_SIZE = 24;
const CONTROLS_HEIGHT = 138;
const COMPACT_HEIGHT = 168;
const COMPACT_INSET = 16;
const LYRICS_HEIGHT = 170;
const LYRICS_PUSH = 165;
const POPUP_ARTIST_OPACITY = 200;
const TRANSPORT_SIZE = 38;
const COMPACT_TRANSPORT_SIZE = 42;
const DRAWER_TRANSPORT_SIZE = 23;
const TRANSPORT_SCALE_VELOCITY_LIMIT = 18;
const TRANSPORT_SHIFT_VELOCITY_LIMIT = 80;
const SEEK_HIT_HEIGHT = 36;
const POPUP_LAND_THRESHOLD = 0.001;
const POPUP_BLUR_THRESHOLD = 0.01;
const LINEAR_CLOSE_RATE = 6.2;
const PANEL_GAP = 8;
const TEXT_PADDING = 18;
const EMPTY_TRACK = {title: 'No media playing', artist: ''};
const TRANSPORT = [
    ['Previous', 'Previous track', -1],
    ['PlayPause', 'Play', 0],
    ['Next', 'Next track', 1],
];

function now() {
    return GLib.get_monotonic_time() / 1e6;
}

function place(actor, x, y, width, height) {
    actor.set_position(Math.round(x), Math.round(y));
    actor.set_size(Math.round(Math.max(1, width)), Math.round(Math.max(1, height)));
}

function stageRect(actor) {
    return [...actor.get_transformed_position(), ...actor.get_transformed_size()];
}

function interpolateRect(source, target, progress) {
    return source.map((value, index) => mix(value, target[index], progress));
}

function localPoint(actor, x, y) {
    const [ok, localX, localY] = actor.transform_stage_point(x, y);
    return ok ? {x: localX, y: localY} : null;
}

function pointInside(actor, x, y) {
    if (!actor.mapped)
        return null;
    const point = localPoint(actor, x, y);
    if (point && point.x >= 0 && point.y >= 0 && point.x <= actor.width && point.y <= actor.height)
        return point;
    return null;
}

function formatTime(microseconds) {
    const total = Math.max(0, Math.floor(microseconds / 1e6));
    const seconds = String(total % 60).padStart(2, '0');
    const minutes = Math.floor(total / 60);
    return minutes >= 60
        ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${seconds}`
        : `${minutes}:${seconds}`;
}

function trackKey(track) {
    return track?.id || (track ? JSON.stringify([track.title, track.artist]) : '');
}

function parseHexColor(value) {
    const match = /^#?([0-9a-fA-F]{6})$/.exec(String(value ?? '').trim());
    const hex = match ? Number.parseInt(match[1], 16) : 0x4f7de8;
    return [(hex >> 16) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255];
}

function accentTint(accent) {
    const dominant = accent.map(channel => channel * 0.55);
    const wash = [];
    for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 3; col++) {
            const shade = 0.42 + row * 0.16 + col * 0.08;
            wash.push(accent.map(channel => Math.min(1, channel * shade)));
        }
    }
    return {dominant, wash};
}

export class Island {
    constructor(settings) {
        this.settings = settings;
        this.desktop = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this.signals = [];
        this.timeline = null;
        this.capture = 0;
        this.grab = null;
        this.closed = false;
        this.artwork = new ArtworkCache();
        this.palette = new PaletteCrossfade();
        this.art = this.prevArt = null;
        this.discArt = this.prevDiscArt = null;
        this.queuedDisc = null;
        this.discDirection = this.queuedDiscDirection = 0;
        this.cava = new CavaVisualizer();
        this.mpris = new MprisManager(settings, player => this._updatePlayer(player));
        this.motion = {
            popup: new Spring1D(0, 520, 24.2, -0.08, 1.08),
            lift: new Spring1D(0, 420, 16, -0.45, 1.2),
            lyrics: new Spring1D(0, 400, 40, 0, 1),
            press: new Spring1D(1),
            pillWidth: new Spring1D(PILL_MIN_WIDTH),
            artistRow: new Spring1D(0, 520, 46, 0, 1),
            drawer: new Spring1D(0, 205, 20.5, -0.08, 1.10),
            disc: new DiscMotion(),
            progress: new CometTrailMotion(),
            seek: new SeekFeedbackMotion(),
        };
        this.hoverScale = 1;
        this.hostTarget = 'panel';
        this.dockPosition = 'end';
        this.isVerticalDock = false;
        this._drawerChrome = false;
        this.dockIconWidth = 48;
        this._actorDestroyed = false;
        this._dockPopupSide = '';
        this.liquidBlurRadius = 5.04;
        this.acrylicBlurRadius = 18;
        this.refractionStrength = 1;
        this.chromaticDispersion = 0.55;
        this.causticEnabled = true;
        this.washDirection = 'bottom-up';
        this.shellWashOpacityDark = 0.72;
        this.shellWashOpacityLight = 0.88;
        this.cardWashOpacityDark = 0.30;
        this.cardWashOpacityLight = 0.36;
        this.rimBrightness = 1;
        this.fresnelOpacity = 1;
        this.coverCornerRadius = 0;
        this.cardCornerRadius = 0;
        this.vinylMode = false;
        this.trackThickness = PROGRESS_TRACK_HEIGHT;
        this.cometTailLength = 190;
        this.cometGlowIntensity = 1;
        this.customAccentEnabled = false;
        this.customAccentRgb = parseHexColor('#4f7de8');
        this.titleFontSize = 16;
        this.artistFontSize = 13;
        this.pillHeight = PILL_HEIGHT;
        this.panelTopGap = PANEL_GAP;
        this.hoverLightIntensity = 1;
        this.rippleIntensity = 1;
        this.incidentLightIntensity = 1;
        this.springStiffness = 520;
        this.springDamping = 24.2;
        this.seamPhase = 0;
        this.ripples = [];
        this.text = {current: EMPTY_TRACK, outgoing: null, progress: 1, direction: 1};
        try {
            this._makePill();
            this._makePopup();
            this._makeDrawer();
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    _connect(object, signal, callback) {
        const id = object.connect(signal, callback);
        this.signals.push([object, id]);
    }

    start() {
        this._connect(this.settings, 'changed', (_settings, key) => this._syncSettings(key));
        for (const key of ['color-scheme', 'gtk-theme', 'enable-animations'])
            this._connect(this.desktop, `changed::${key}`, () => this._syncSettings(key));
        this._connect(Main.overview, 'showing', () => this._closeOverlays(true));
        this._connect(global.display, 'in-fullscreen-changed', () => {
            if (this._monitor()?.inFullscreen)
                this._closeOverlays(true);
        });
        this._connect(Main.layoutManager, 'monitors-changed', () => this._invalidatePopupLayout(true));
        this._connect(Main.layoutManager.panelBox, 'notify::allocation', () => this._invalidatePopupLayout(true));
        this._syncSettings();
        this.mpris.start();
    }

    _makePill() {
        this.actor = new St.Widget({
            style_class: 'glass-media-slot', y_align: Clutter.ActorAlign.CENTER,
            layout_manager: new Clutter.FixedLayout(),
            x_expand: false,
        });
        this._actorDestroyed = false;
        this.actor.connect('destroy', () => {
            this._actorDestroyed = true;
        });
        this.pill = new St.Button({
            style_class: 'glass-media-pill', can_focus: true, track_hover: true,
            x_expand: true, y_align: Clutter.ActorAlign.CENTER, accessible_name: EMPTY_TRACK.title,
        });
        this.pill.set_pivot_point(0.5, 0.5);
        this.actor.add_child(this.pill);
        const content = new St.Widget();
        this.pill.set_child(content);
        this.pillSurface = canvas((cr, w, h) =>
            drawMaterial(cr, w, h, this._materialState({
                pill: true, noRim: this.pillLight.visible,
            })));
        this.pillLight = canvas((cr, w, h) => {
            if (!this._unifiedCapsule() || this.material === 'transparent_borderless')
                return;
            drawIslandBorder(cr, w, h, this._materialState({
                drawerDirection: this.drawerDirection,
            }));
        }, {visible: false});
        this.pillCover = canvas((cr, w, h) =>
            drawCover(cr, w, h, this._renderArt(this.vinyl),
                this._pillCoverRadius(), this.vinyl ? this.motion.disc.angle % 360 : null,
                {material: this.material, dark: this.dark, compact: true,
                    rimBrightness: this.rimBrightness, fresnelOpacity: this.fresnelOpacity,
                    hoverLight: this.hoverLightIntensity}));
        this.pillSpectrum = this._makeSpectrum();
        this.pillTitle = new St.Label({
            style_class: 'glass-media-pill-title', text: EMPTY_TRACK.title,
        });
        this.pillArtist = new St.Label({style_class: 'glass-media-pill-artist'});
        for (const label of [this.pillTitle, this.pillArtist])
            label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        for (const child of [this.pillSurface, this.pillLight, this.pillCover, this.pillSpectrum,
            this.pillTitle, this.pillArtist])
            content.add_child(child);
        for (const label of [this.pillTitle, this.pillArtist]) {
            this._connect(label, 'style-changed', () => {
                this.pillMetricsDirty = true;
                this._wake();
            });
        }
        this._connect(this.actor, 'notify::allocation', () => this._invalidatePopupLayout());
        this._connect(this.actor, 'notify::mapped', () => {
            if (!this.actor.mapped) {
                this.timeline?.stop();
                this._closeOverlays(true);
            } else {
                this._wake();
            }
        });
        this._connect(this.pill, 'notify::hover', () => {
            // Theme hover styles must not change the allocation the spring is driving.
            this._layoutPill();
            this.drawerDismissed = false;
            this._updateDrawer();
            this._wake();
        });
        this._connect(this.pill, 'notify::pressed', () => {
            this.motion.press.target = this.pill.pressed ? 0.94 : 1;
            if (!this.pill.pressed)
                this.motion.press.velocity = 4.6 * this.speed;
            this._wake();
        });
        this._connect(this.pill, 'clicked', () => {
            if (this.mode === 'side_expand') {
                this.drawerPinned = !this.drawerPinned;
                this.drawerDismissed = false;
                this._updateDrawer();
            } else {
                this._setPopup(!this.popupOpen);
            }
        });
        this._connect(this.pill, 'key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape && this.drawerAttached) {
                this._closeOverlays(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _makePopup() {
        this.popupRimAlpha = 1;
        this._wasPopupSettled = false;
        this._settledRedrawId = 0;
        // The backdrop samples the stage before the popup paints over it.
        this.popupGroup = new Clutter.Actor({visible: false, clip_to_allocation: false});
        this.backdrop = new RoundedBackdrop();
        this.popupGroup.add_child(this.backdrop);
        this.popup = new St.Widget({
            style_class: 'glass-media-popup', reactive: true,
            can_focus: false, accessible_name: 'Media controls',
        });
        this.popupGroup.add_child(this.popup);
        this.popupSurface = canvas((cr, w, h) =>
            drawMaterial(cr, w, h, this._materialState({
                radius: this.shellRadius, rimAlpha: this.popupRimAlpha, compact: this.mode !== 'fullsize',
            })));
        this.popupCapsule = canvas((cr, w, h) =>
            drawMaterial(cr, w, h, this._materialState({
                pill: true, radius: this.shellRadius, compact: this.mode !== 'fullsize',
            })));
        this.popupPointer = {x: 0, y: 0, alpha: 0, target: 0};
        this.popupLight = canvas((cr, w, h) => drawSurfaceLight(cr, w, h, this._materialState({
            radius: this.shellRadius, pointer: this.popupPointer, compact: this.mode !== 'fullsize',
        })), {visible: false});
        for (const actor of [this.popupSurface, this.popupCapsule, this.popupLight])
            this.popup.add_child(actor);
        this.body = new St.Widget({clip_to_allocation: true, can_focus: false});
        this.popup.add_child(this.body);
        this.controls = new St.Widget({style_class: 'glass-media-controls', can_focus: false});
        this.body.add_child(this.controls);
        this.controlSurface = canvas((cr, w) =>
            drawPlaybackCard(cr, w, this.controls.height, this._materialState({
                radius: this.panelRadius, rimAlpha: this.popupRimAlpha, pointer: this.panelPointer,
                fullsize: this.mode === 'fullsize',
            })));
        this.controls.add_child(this.controlSurface);
        this.panelPointer = {x: 0, y: 0, alpha: 0};
        this.panelLight = canvas((cr, w, h) => drawSurfaceLight(cr, w, h, this._materialState({
            panel: true, radius: this.panelRadius, pointer: this.panelPointer, compact: this.mode !== 'fullsize',
            ripples: this.ripples.filter(ripple => !ripple.side),
        })), {visible: false});
        this.controls.add_child(this.panelLight);
        this.coverPointer = {x: 0, y: 0, alpha: 0};
        this.album = canvas((cr, w, h) =>
            drawCover(cr, w, h, this._renderArt(this._coverIsDisc()), this.coverRadius,
                this._coverIsDisc() ? this.motion.disc.angle % 360 : null, {
                material: this.material, dark: this.dark, compact: this.mode !== 'fullsize',
                pointer: this.coverPointer, rimBrightness: this.rimBrightness,
                fresnelOpacity: this.fresnelOpacity, hoverLight: this.hoverLightIntensity,
            }));
        this.albumButton = new St.Button({
            child: this.album, can_focus: false, track_hover: true,
            style: 'padding: 0;', accessible_name: 'Show lyrics',
        });
        this.body.add_child(this.albumButton);
        this._connect(this.albumButton, 'clicked', () => {
            if (this.lyricsEnabled && this.popupOpen)
                this._setLyricsOpen(!this.motion.lyrics.target);
        });
        // Older Shell versions set a pointer cursor on the display instead of individual actors.
        if (!this.albumButton.set_cursor_type)
            this._connect(this.albumButton, 'notify::hover', () => this._updateAlbumCursor());
        this.lyricsPane = new LyricsPane(seconds => this.mpris.seekTo(seconds));
        this.lyricsClip = new St.Widget({visible: false, clip_to_allocation: true, can_focus: false});
        this.lyricsClip.add_child(this.lyricsPane.actor);
        this.body.add_child(this.lyricsClip);
        this.trackText = new St.Widget({accessible_role: Atk.Role.LABEL, can_focus: false});
        this.body.add_child(this.trackText);
        this.trackLines = [this.pillTitle, this.pillArtist].map((label, index) => {
            const artist = index === 1;
            const key = artist ? 'artist' : 'title';
            const row = new St.Widget({
                clip_to_allocation: true, can_focus: false, x_align: Clutter.ActorAlign.START,
            });
            const source = new Clutter.Clone({source: label});
            const current = canvas((cr, w, h) =>
                drawTrackLine(cr, w, h, this.text.current[key], artist, this.dark,
                    artist ? this.artistFontSize : this.titleFontSize));
            const outgoing = canvas((cr, w, h) =>
                drawTrackLine(cr, w, h, this.text.outgoing?.[key], artist, this.dark,
                    artist ? this.artistFontSize : this.titleFontSize));
            for (const actor of [source, outgoing, current])
                row.add_child(actor);
            this.trackText.add_child(row);
            return {row, source, current, outgoing};
        });
        this.cardSpectrum = this._makeSpectrum();
        this.controls.add_child(this.cardSpectrum);
        this.seekBar = canvas((cr, w, h) =>
            drawProgress(cr, w, h, this.motion.progress, this.dark, this._renderArt(),
                this._progressStyle(), this.trackHeight, {
                    cometTail: this.cometTailLength, cometGlow: this.cometGlowIntensity,
                }));
        this.seekHit = new St.Widget({
            style_class: 'glass-media-progress-hit', can_focus: false,
            accessible_name: 'Playback position', accessible_role: Atk.Role.SLIDER,
        });
        this.controls.add_child(this.seekBar);
        this.controls.add_child(this.seekHit);
        this.elapsed = new St.Label({style_class: 'glass-media-time', text: '0:00', can_focus: false});
        this.duration = new St.Label({style_class: 'glass-media-time', text: '–:––', can_focus: false});
        this.durationBox = new St.BoxLayout({can_focus: false});
        this.durationBox.add_child(new St.Widget({x_expand: true, can_focus: false}));
        this.durationBox.add_child(this.duration);
        this.controls.add_child(this.elapsed);
        this.controls.add_child(this.durationBox);
        this.transportRow = new St.Widget({can_focus: false});
        this.controls.add_child(this.transportRow);
        this.popupButtons = TRANSPORT.map(spec => this._makeTransport(this.transportRow, spec, false));
        // Under a modal grab Clutter can start event propagation at the
        // grabbed actor. Handle that path as well as stage-wide capture.
        this._connect(this.popup, 'captured-event', (_actor, event) =>
            this.popupOpen ? this._capture(event) : Clutter.EVENT_PROPAGATE);
        this._connect(this.popup, 'motion-event', (_actor, event) => {
            this._moveButtonLights(this.popupButtons, ...event.get_coords());
            return Clutter.EVENT_PROPAGATE;
        });
        this._connect(this.popup, 'leave-event', () => {
            if (this.pointerLight)
                this._wake();
            return Clutter.EVENT_PROPAGATE;
        });
        this._connect(this.popup, 'key-press-event', (_actor, event) => this._seekKey(event));
    }

    _makeDrawer() {
        this.drawer = new St.Widget({
            style_class: 'glass-media-drawer', reactive: true, track_hover: true,
            visible: false, clip_to_allocation: true,
        });
        this.drawerSurface = canvas((cr, w, h) =>
            drawMaterial(cr, w, h, this._materialState({
                compact: true, drawerDirection: this.drawerDirection,
            })));
        this.drawerLight = canvas((cr, w, h) => drawSurfaceLight(cr, w, h, this._materialState({
            seam: {atRight: this.drawerDirection < 0, alpha: this.seamAlpha ?? 0},
            ripples: this.ripples.filter(ripple => ripple.side),
        })));
        this.drawer.add_child(this.drawerSurface);
        this.drawerSpectrum = this._makeSpectrum();
        this.drawer.add_child(this.drawerSpectrum);
        this.drawer.add_child(this.drawerLight);
        this.drawerButtons = TRANSPORT.map(spec => this._makeTransport(this.drawer, spec, true));
        this._connect(this.drawer, 'notify::hover', () => this._updateDrawer());
        this._connect(this.drawer, 'motion-event', (_actor, event) => {
            this._moveButtonLights(this.drawerButtons, ...event.get_coords());
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _makeTransport(parent, [method, label, direction], side) {
        const size = side ? DRAWER_TRANSPORT_SIZE : TRANSPORT_SIZE;
        const button = {
            method, direction, side,
            capable: false, playing: false, dark: false, layoutScale: 1,
            scale: new Spring1D(1, 520, 26, 0.76, 1.18), shift: new Spring1D(0, 455, 24, -8, 8),
            shake: Infinity, pointer: {x: 0, y: 0, alpha: 0, target: 0},
        };
        button.actor = new St.Button({
            style_class: 'glass-media-control-btn',
            track_hover: true, can_focus: false, accessible_name: label,
        });
        button.actor.set_pivot_point(0.5, 0.5);
        button.glyph = canvas((cr, w, h) => {
            if (!side) {
                cr.save();
                drawButtonLight(cr, w, h, button.pointer, button.dark, this._renderArt(),
                    this.hoverLightIntensity);
                cr.restore();
            }
            const light = side ? null : this.cometLight;
            // The track and the row share panel coordinates. A press or shake can move the button center.
            const incident = light && {
                dx: this.seekBar.x + light.headX -
                    (this.transportRow.x + button.actor.x + button.actor.width / 2 + button.actor.translation_x),
                dy: this.seekBar.y + this.seekBar.height / 2 -
                    (this.transportRow.y + button.actor.y + button.actor.height / 2 + button.actor.translation_y),
                color: light.color, strength: light.strength, reveal: light.reveal,
                intensity: this.incidentLightIntensity,
            };
            drawTransportGlyph(cr, w, h, {
                direction, dark: button.dark, playing: button.playing, capable: button.capable,
                hover: button.actor.hover, pressed: button.actor.pressed, incident,
                compact: side,
            });
        }, {width: size, height: size});
        button.actor.set_child(button.glyph);
        parent.add_child(button.actor);
        const kickOnRelease = () => {
            const speed = this.speed;
            const scaleLimit = TRANSPORT_SCALE_VELOCITY_LIMIT * speed;
            button.scale.velocity = clamp(button.scale.velocity + (direction ? 2.6 : 5.8) * speed,
                -scaleLimit, scaleLimit);
            if (direction)
                button.shift.velocity = -direction * TRANSPORT_SHIFT_VELOCITY_LIMIT * speed;
        };
        this._connect(button.actor, 'notify::pressed', () => {
            button.glyph.queue_repaint();
            button.scale.target = button.actor.pressed ? direction ? 0.94 : 0.84 : 1;
            button.shift.target = button.actor.pressed ? direction * 3.8 : 0;
            if (!button.actor.pressed)
                kickOnRelease();
            this._wake();
        });
        this._connect(button.actor, 'notify::hover', () => {
            button.glyph.queue_repaint();
            if (!button.actor.hover)
                button.pointer.target = 0;
            this._wake();
        });
        this._connect(button.actor, 'clicked', () => {
            // A direct activation can arrive without a press and release.
            if (button.scale.target === 1 && button.scale.settled)
                kickOnRelease();
            this._transport(button);
        });
        return button;
    }

    _syncSettings(key) {
        const oldMode = this.mode;
        const oldVinyl = this.vinyl;
        const oldRemote = this.remoteArt;
        this.mode = this.settings.get_string('display-mode');
        this.vinylMode = this.settings.get_boolean('vinyl-mode');
        this.vinyl = this.mode === 'side_expand' && !this.settings.get_boolean('side-show-track-info');
        this.material = this.settings.get_string('material');
        const appearance = this.settings.get_string('appearance');
        const scheme = this.desktop.get_string('color-scheme');
        this.dark = appearance === 'dark' || (appearance === 'system' &&
            (scheme === 'prefer-dark' || (scheme === 'default' &&
                this.desktop.get_string('gtk-theme').toLowerCase().includes('dark'))));
        this.liquidBlurRadius = this.settings.get_double('liquid-blur-radius');
        this.acrylicBlurRadius = this.settings.get_double('acrylic-blur-radius');
        this.refractionStrength = this.settings.get_double('refraction-strength');
        this.chromaticDispersion = this.settings.get_double('chromatic-dispersion');
        this.causticEnabled = this.settings.get_boolean('caustic-enabled');
        this.washDirection = this.settings.get_string('wash-direction');
        this.shellWashOpacityDark = this.settings.get_double('shell-wash-opacity-dark');
        this.shellWashOpacityLight = this.settings.get_double('shell-wash-opacity-light');
        this.cardWashOpacityDark = this.settings.get_double('card-wash-opacity-dark');
        this.cardWashOpacityLight = this.settings.get_double('card-wash-opacity-light');
        this.rimBrightness = this.settings.get_double('rim-brightness');
        this.fresnelOpacity = this.settings.get_double('fresnel-opacity');
        this.coverCornerRadius = this.settings.get_int('cover-corner-radius');
        this.cardCornerRadius = this.settings.get_int('card-corner-radius');
        this.trackThickness = this.settings.get_double('track-thickness');
        this.cometTailLength = this.settings.get_int('comet-tail-length');
        this.cometGlowIntensity = this.settings.get_double('comet-glow-intensity');
        this.customAccentEnabled = this.settings.get_boolean('custom-accent-enabled');
        this.customAccentRgb = parseHexColor(this.settings.get_string('custom-accent-color'));
        this.titleFontSize = this.settings.get_int('title-font-size');
        this.artistFontSize = this.settings.get_int('artist-font-size');
        this.pillHeight = this.settings.get_int('pill-height');
        this.panelTopGap = this.settings.get_int('panel-top-gap');
        this.hoverLightIntensity = this.settings.get_double('hover-light-intensity');
        this.rippleIntensity = this.settings.get_double('ripple-intensity');
        this.incidentLightIntensity = this.settings.get_double('incident-light-intensity');
        this.springStiffness = this.settings.get_double('spring-stiffness');
        this.springDamping = this.settings.get_double('spring-damping');
        this.backdrop.setOptics(this.liquidBlurRadius, this.acrylicBlurRadius,
            this.refractionStrength, this.chromaticDispersion);
        this.backdrop.setAppearance(this.material, this.dark);
        this.animations = this.desktop.get_boolean('enable-animations');
        this.corner = this.settings.get_int('expanded-corner-radius');
        this.tint = this.settings.get_double('album-tint');
        const defaultTint = this.settings.get_default_value('album-tint').get_double();
        this.washStrength = this.tint / (defaultTint || 1);
        this.speed = clamp(this.settings.get_int('animation-speed') / 100, 0.25, 2.5);
        this.elastic = this.settings.get_boolean('elastic-animation');
        this.closeStyle = this.settings.get_string('close-animation');
        this.postLandingSwell = this.settings.get_boolean('post-landing-swell');
        if (!this.postLandingSwell)
            this.motion.lift.snap(0);
        this.hoverAmount = this.settings.get_double('hover-scale');
        this.hoverLerp = this.settings.get_double('hover-lerp-speed');
        this.pointerLight = this.settings.get_boolean('pointer-light');
        this.feedback = this.settings.get_boolean('feedback-animation');
        this.comet = this.settings.get_boolean('comet-glow');
        this.progressStyle = this.settings.get_string('progress-style');
        this.cavaEnabled = this.settings.get_boolean('cava-enabled');
        this.cavaBars = this.settings.get_int('cava-bars');
        this.cavaPlacement = this.settings.get_string('cava-placement');
        this.pillSpectrumSpace = this.cavaEnabled && this.cavaPlacement !== 'card' && !this.vinyl
            ? PILL_SPECTRUM_WIDTH + 5 : 0;
        this.cavaSensitivity = this.settings.get_int('cava-sensitivity');
        this.cavaSmoothing = this.settings.get_double('cava-smoothing');
        this.remoteArt = this.settings.get_boolean('download-artwork');
        this.pillWidth = this.settings.get_int('pill-width');
        this.expandedWidth = this.settings.get_int('expanded-width');
        this.expandedHeight = this.settings.get_int('expanded-height');
        this.popupSpacing = this.settings.get_int('popup-spacing');
        this.cardGap = this.settings.get_int('popup-card-gap');
        this.lyricsEnabled = this.settings.get_boolean('lyrics-enabled');
        this.albumButton.reactive = this.lyricsEnabled;
        this.lyricsPane.setDark(this.dark);
        this._updateAlbumCursor();
        if (!this.lyricsEnabled && this.motion.lyrics.target)
            this._setLyricsOpen(false);
        if (oldMode && (oldMode !== this.mode || key === 'panel-position'))
            this._closeOverlays(true);
        if (oldVinyl !== this.vinyl) {
            this.motion.disc.reset();
            this.motion.disc.angle = 0;
            this.discArt = this.art;
            this.prevDiscArt = this.prevArt;
            this.pendingSkip = this.queuedDisc = null;
            this.discDirection = this.queuedDiscDirection = 0;
        }
        if (!this.pointerLight) {
            for (const button of [...this.popupButtons, ...this.drawerButtons])
                button.pointer.target = 0;
        }
        if (!this.feedback)
            this.ripples.length = 0;
        for (const surface of [this.pill, this.popup]) {
            if (this.dark)
                surface.remove_style_class_name('glass-media-light');
            else
                surface.add_style_class_name('glass-media-light');
        }
        this._configureSprings();
        this._retargetPill(!oldMode || oldVinyl !== this.vinyl);
        this._layoutPill();
        this._updateVisibility();
        this.mpris.refresh();
        this._updateButtonState();
        if (oldRemote !== undefined && oldRemote !== this.remoteArt)
            this._loadArtwork(this.player?.track.artUrl ?? '');
        this._updateDrawer();
        this.popupLayout = null;
        if (this.popupAttached)
            this._layoutPopup();
        this._repaintArtwork();
        this._repaintTrackText();
        this.seekBar.queue_repaint();
        this._wake();
    }

    _retargetPill(immediate = false) {
        this.pillMetricsDirty = false;
        const {pillWidth, artistRow} = this.motion;
        const hasArtist = !!this.text.current.artist;
        const width = this.vinyl ? this._scaled(VINYL_SIZE) : Math.round(compactWidth(this.pillHeight, this.pillWidth));
        pillWidth.target = width;
        artistRow.target = hasArtist ? 1 : 0;
        if (immediate || !this.animations || !this.actor.mapped) {
            pillWidth.snap();
            artistRow.snap();
        }
    }

    setDockOrientation(isVertical, dockWidth = 48) {
        const vertical = !!isVertical;
        const width = Math.max(36, Math.min(72, dockWidth || 48));
        if (this.isVerticalDock === vertical && (!vertical || this.dockIconWidth === width))
            return;
        this.isVerticalDock = vertical;
        this.dockIconWidth = width;
        this._dockPopupSide = '';
        this.popupLayout = null;
        if (this.drawerAttached)
            this._adoptDrawer();
        if (Number.isFinite(this.pillWidth))
            this._retargetPill(true);
        this._layoutPill();
        this._syncSpectrum();
        if (this.popupAttached)
            this._layoutPopup();
        if (this.drawerAttached)
            this._layoutDrawer();
        this._wake();
    }

    _ensureDockBadge() {
        if (this.dockBadge)
            return;
        this.dockBadge = new St.Icon({
            icon_name: 'media-playback-start-symbolic',
            icon_size: 10,
            visible: false,
            opacity: 210,
        });
        this.pill.get_child().add_child(this.dockBadge);
    }

    _layoutPill() {
        if (this.isVerticalDock) {
            const size = this.dockIconWidth || 48;
            this.pill.set_position(0, 0);
            this.actor.set_size(size, size);
            this.pill.x_expand = false;
            this.pill.set_size(size, size);
            place(this.pillSurface, 0, 0, size, size);
            const art = Math.round(size * 0.72);
            place(this.pillCover, (size - art) / 2, (size - art) / 2, art, art);
            this.pillSurface.visible = true;
            this.pillLight.visible = false;
            this.pillTitle.visible = false;
            this.pillArtist.visible = false;
            this.pillSpectrum.visible = false;
            this._ensureDockBadge();
            const playing = !!(this.togglePrediction?.playing ?? this.player?.playing);
            this.dockBadge.icon_name = playing
                ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
            this.dockBadge.visible = true;
            const badge = Math.max(10, Math.round(size * 0.28));
            place(this.dockBadge, size - badge - 2, size - badge - 2, badge, badge);
            return;
        }
        if (this.dockBadge)
            this.dockBadge.visible = false;
        this.pill.x_expand = true;
        if (this.drawerAttached && !this.isVerticalDock && this._layoutDrawer())
            return;
        const width = Math.round(this.motion.pillWidth.value);
        const height = this.vinyl ? this._scaled(VINYL_SIZE) : this.pillHeight;
        this._placePillContent(0, width, width, height);
        this.pill.set_position(0, 0);
        this.actor.set_size(width, height);
    }

    _unifiedCapsule() {
        return this.mode === 'side_expand' && !this.isVerticalDock && !!this.drawerAttached;
    }

    _placePillContent(shift, contentWidth, surfaceWidth, height) {
        this.pill.set_size(surfaceWidth, height);
        const unified = this._unifiedCapsule() && surfaceWidth > contentWidth;
        place(this.pillSurface, 0, 0, surfaceWidth, height);
        place(this.pillLight, 0, 0, surfaceWidth, height);
        this.pillLight.visible = unified && this.material !== 'transparent_borderless';
        if (unified)
            this.pillSurface.queue_repaint();
        const art = this.vinyl ? height : this._scaled(PILL_ART_SIZE);
        place(this.pillCover, (this.vinyl ? 0 : this._scaled(PILL_ART_INSET)) + shift,
            (height - art) / 2, art, art);
        if (this.vinyl)
            place(this.pillSpectrum, shift + 5, height - 8, Math.max(1, contentWidth - 10), 6);
        else
            place(this.pillSpectrum,
                shift + contentWidth - PILL_RIGHT_PADDING - PILL_SPECTRUM_WIDTH,
                (height - 12) / 2, PILL_SPECTRUM_WIDTH, 12);
        this.pillSurface.visible = this.pillTitle.visible = !this.vinyl;
        this._layoutPillText(contentWidth, shift);
    }

    _layoutPillText(contentWidth = Math.round(this.motion.pillWidth.value), shift = 0) {
        const hasArtist = !!this.text.current.artist;
        this.pillArtist.visible = !this.vinyl && hasArtist;
        const textX = this._scaled(PILL_TEXT_X) + shift;
        const width = Math.max(1, contentWidth - this._scaled(PILL_TEXT_X) - this.pillSpectrumSpace - PILL_RIGHT_PADDING);
        place(this.pillTitle, textX, this._scaled(2), width, this._scaled(13));
        place(this.pillArtist, textX, this._scaled(15), width, this._scaled(10));
        const rowOffset = 5 * (1 - this.motion.artistRow.value);
        this.pillTitle.translation_y = this.pillArtist.translation_y = rowOffset;
        this.pillArtist.opacity = Math.round(255 * this.motion.artistRow.value);
    }

    _repaintTrackText() {
        for (const {current, outgoing} of this.trackLines) {
            current.queue_repaint();
            outgoing.queue_repaint();
        }
    }

    _renderArt(disc = false) {
        const image = disc ? this.discArt : this.art;
        if (!image && !this.art && this.palette.settled)
            return null;
        const rendered = {...(image ?? {}), ...this.palette.sample(), surface: image?.surface ?? null,
            prevSurface: (disc ? this.prevDiscArt : this.prevArt)?.surface ?? null,
            artFade: this.palette.settled ? 1 : smootherstep(this.palette.progress)};
        if (this.customAccentEnabled) {
            const tint = accentTint(this.customAccentRgb);
            rendered.accent = this.customAccentRgb;
            rendered.dominant = tint.dominant;
            rendered.wash = tint.wash;
            rendered.washSurface = null;
            rendered.prevWashSurface = null;
            rendered.customWash = true;
        }
        return rendered;
    }

    _scaled(size) {
        return size * this.pillHeight / PILL_HEIGHT;
    }

    _coverIsDisc() {
        return this.vinylMode && (this.mode === 'fullsize' || this.mode === 'compact');
    }

    _pillCoverRadius() {
        if (this.isVerticalDock) {
            const art = Math.round((this.dockIconWidth || 48) * 0.72);
            if (this.coverCornerRadius > 0)
                return Math.min(this.coverCornerRadius, art / 2);
            return Math.max(4, art * 0.22);
        }
        const art = this._scaled(PILL_ART_SIZE);
        if (this.coverCornerRadius > 0)
            return Math.min(this.coverCornerRadius, art / 2);
        return PILL_ART_RADIUS * this.pillHeight / PILL_HEIGHT;
    }

    _materialState(extra = {}) {
        return {material: this.material, dark: this.dark, art: this._renderArt(),
            tint: this.tint, washStrength: this.washStrength, corner: this.corner,
            washDirection: this.washDirection,
            shellWashDark: this.shellWashOpacityDark, shellWashLight: this.shellWashOpacityLight,
            cardWashDark: this.cardWashOpacityDark, cardWashLight: this.cardWashOpacityLight,
            rimBrightness: this.rimBrightness, fresnelOpacity: this.fresnelOpacity,
            causticEnabled: this.causticEnabled,
            hoverLight: this.hoverLightIntensity, rippleLight: this.rippleIntensity,
            ...extra};
    }

    _updatePlayer(player) {
        if (this.closed)
            return;
        const {text, motion} = this;
        const sessionChanged = player !== this.player;
        const newTrack = player?.track;
        const key = trackKey(newTrack);
        const changed = sessionChanged || key !== this.trackKey;
        const artUrl = newTrack?.artUrl ?? '';
        const artChanged = artUrl !== this.artUrl;
        const nextText = player ? {
            title: newTrack.title || 'Unknown track', artist: newTrack.artist,
        } : EMPTY_TRACK;
        this.player = player;
        this.trackKey = key;
        if (this.motion.lyrics.target)
            this.lyricsPane.showTrack(newTrack);
        if (sessionChanged) {
            this.pendingSkip = this.queuedDisc = this.togglePrediction = null;
            this.queuedDiscDirection = 0;
            motion.disc.reset();
            this.discArt = this.art;
            this.prevDiscArt = this.prevArt;
        }
        const textChanged = text.current.title !== nextText.title || text.current.artist !== nextText.artist;
        const skipDirection = this.pendingSkip && now() <= this.pendingSkip.until ? this.pendingSkip.direction : 0;
        if (changed) {
            this._finishSeek(false);
            motion.progress.snap(0);
            this.discDirection = skipDirection;
        }
        // A player can publish the track ID before its labels.
        if (this.vinyl ? changed : textChanged)
            this.pendingSkip = null;
        if (textChanged) {
            const previous = text.current;
            text.current = nextText;
            this.pillTitle.text = nextText.title;
            this.pillArtist.text = nextText.artist;
            this._retargetPill();
            this._layoutPill();
            this.trackText.set_accessible_name([nextText.title, nextText.artist].filter(Boolean).join(', '));
            const swap = this.animations && this.popupOpen && this.motion.popup.value > 0.85;
            if (swap) {
                if (skipDirection || changed || !text.outgoing)
                    text.direction = skipDirection || 1;
                text.outgoing = {title: previous.title, artist: previous.artist};
                text.progress = 0;
                this._animateTrackText(1);
            } else {
                this._hideOutgoingTrackLabels();
            }
            this._repaintTrackText();
        }
        this.pill.set_accessible_name(this.vinyl
            ? `Media controls: ${nextText.title}` : nextText.title);
        if (changed || artChanged || !player)
            this._loadArtwork(artUrl, changed && !artChanged);
        this._updateVisibility();
        this._updateButtonState();
        this._updateDrawer();
        this._wake();
    }

    _loadArtwork(uri, force = false) {
        this.artRequest?.cancel();
        this.artRequest = null;
        this.artUrl = uri;
        if (force)
            this.artwork.invalidate(uri);
        if (!uri || (!this.remoteArt && uri.startsWith('https://'))) {
            this._applyArtwork(null);
            return;
        }
        const cached = this.artwork.peek(uri);
        if (cached) {
            this._applyArtwork(cached);
            return;
        }
        this.queuedDisc = null;
        this.queuedDiscDirection = 0;
        const request = new Gio.Cancellable();
        this.artRequest = request;
        this.artwork.load(uri, this.remoteArt, request).catch(() => null).then(art => {
            if (this.closed || this.artRequest !== request)
                return;
            this.artRequest = null;
            this._applyArtwork(art);
            this._wake();
        });
    }

    _applyArtwork(art) {
        const fade = this.animations ? smootherstep(this.palette.progress) : 1;
        if (art !== this.art)
            this.prevArt = snapshotArtwork(this.prevArt, this.art, fade);
        this._showDiscArt(art, fade);
        this.art = art;
        this.palette.retarget(art, blendWashSurfaces, this.animations);
        if (this.palette.settled)
            this.prevArt = this.prevDiscArt = null;
        this._repaintArtwork();
    }

    _showDiscArt(art, fade) {
        const direction = this.discDirection;
        this.discDirection = 0;
        if (this.animations && this.vinyl) {
            if (direction) {
                this.queuedDisc = art;
                this.queuedDiscDirection = direction;
                // Keep both cover layers on the outgoing art while the palette fades.
                this.prevDiscArt = this.discArt;
                return;
            }
            if (this.queuedDiscDirection && art === this.queuedDisc)
                return;
        }
        this.queuedDisc = null;
        this.queuedDiscDirection = 0;
        if (art !== this.discArt) {
            this.prevDiscArt = this.vinyl
                ? snapshotArtwork(this.prevDiscArt, this.discArt, fade) : this.prevArt;
            this.discArt = art;
        }
    }

    _repaintArtwork() {
        for (const area of [this.pillSpectrum, this.cardSpectrum, this.drawerSpectrum,
            this.pillCover, this.pillSurface, this.pillLight, this.album, this.popupSurface,
            this.popupCapsule, this.controlSurface, this.seekBar, this.drawerSurface, this.drawerLight])
            area.queue_repaint();
        for (const button of [...this.popupButtons, ...this.drawerButtons])
            button.glyph.queue_repaint();
        this._repaintPopupLight();
    }

    _repaintPopupLight() {
        this.popupLight.visible = (this.mode === 'fullsize' || this.mode === 'compact') && this.popupPointer.alpha > 0;
        if (this.popupLight.visible)
            this.popupLight.queue_repaint();
        this.panelLight.visible = this.panelPointer.alpha > 0 || this.ripples.some(ripple => !ripple.side);
        if (this.panelLight.visible)
            this.panelLight.queue_repaint();
    }

    _updateVisibility() {
        this.actor.visible = !!this.player || !this.settings.get_boolean('hide-when-inactive');
        if (!this.actor.visible)
            this._closeOverlays(true);
    }

    _updateButtonState() {
        const player = this.player;
        if (this.togglePrediction && (this.togglePrediction.player !== player ||
            this.togglePrediction.playing === player?.playing || this.togglePrediction.until < now()))
            this.togglePrediction = null;
        const playing = !!(this.togglePrediction?.playing ?? player?.playing);
        for (const button of [...this.popupButtons, ...this.drawerButtons]) {
            const capable = !!this._canTransport(button);
            const dark = this.dark;
            const showPause = !button.direction && playing;
            if (!button.direction && showPause !== button.playing)
                button.actor.set_accessible_name(playing ? 'Pause' : 'Play');
            if (capable !== button.capable || dark !== button.dark || showPause !== button.playing) {
                Object.assign(button, {capable, dark, playing: showPause});
                button.glyph.queue_repaint();
            }
        }
        if (this.dockBadge) {
            this.dockBadge.icon_name = playing
                ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        }
        const seekable = !!player?.canSeek;
        this.seekHit.reactive = seekable;
        if (!seekable)
            this._finishSeek(false);
    }

    _canTransport(button) {
        if (button.direction < 0)
            return this.player?.canPrevious;
        if (button.direction > 0)
            return this.player?.canNext;
        return this.player?.canToggle;
    }

    async _transport(button) {
        if (!button.side && !this.popupOpen)
            return;
        if (!this._canTransport(button)) {
            button.shake = 0;
            this._wake();
            return;
        }
        const player = this.player;
        if (this.feedback && this.animations) {
            const [x, y] = button.actor.get_transformed_position();
            const [width, height] = button.actor.get_transformed_size();
            const root = button.side ? this.drawer : this.controls;
            const coordinates = button.actor.hover ? global.get_pointer() : [x + width / 2, y + height / 2];
            const point = localPoint(root, coordinates[0], coordinates[1]);
            if (point) {
                this.ripples.push({...point, side: button.side, age: 0});
                this.ripples = this.ripples.slice(-5);
            }
        }
        if (button.direction) {
            this.pendingSkip = {direction: button.direction, until: now() + 3};
        } else {
            // Commit the glyph while the button is compressed, including quick
            // taps and keyboard activations that finish between animation ticks.
            if (this.animations) {
                button.scale.value = 0.84;
                this._applyButtonScale(button);
            }
            this.togglePrediction = {player, playing: !player.playing, until: now() + 0.8};
            this._updateButtonState();
        }
        this._wake();
        const request = button.direction ? this.pendingSkip : this.togglePrediction;
        const success = await player.transport(button.method);
        if (!success && !this.closed && this.player === player) {
            if (button.direction && this.pendingSkip === request)
                this.pendingSkip = null;
            if (!button.direction && this.togglePrediction === request)
                this.togglePrediction = null;
            button.shake = 0;
            this._updateButtonState();
            this._wake();
        }
    }

    _monitor() {
        return Main.layoutManager.findMonitorForActor(this.actor) ?? Main.layoutManager.primaryMonitor;
    }

    _canOpen() {
        const monitor = this._monitor();
        return this.actor.mapped && monitor && !monitor.inFullscreen && !Main.overview.visible;
    }

    _updateAlbumCursor() {
        if (this.albumButton.set_cursor_type) {
            this.albumButton.set_cursor_type(this.lyricsEnabled
                ? Clutter.CursorType.POINTER : Clutter.CursorType.INHERIT);
        } else {
            const pointer = !!(this.lyricsEnabled && this.popupOpen && this.albumButton.hover);
            if (pointer !== !!this.albumPointer) {
                global.display.set_cursor(pointer ? Meta.Cursor.POINTING_HAND : Meta.Cursor.DEFAULT);
                this.albumPointer = pointer;
            }
        }
    }

    _setLyricsOpen(open) {
        this.motion.lyrics.target = open ? 1 : 0;
        this.albumButton.set_accessible_name(open ? 'Hide lyrics' : 'Show lyrics');
        if (open) {
            this.lyricsPane.showTrack(this.player?.track);
            this._paintTime(now());
        } else {
            this.lyricsPane.stop();
        }
        this._wake();
    }

    _pillSourceRects() {
        return [stageRect(this.pill), stageRect(this.pillCover), stageRect(this.pillTitle),
            this.pillArtist.visible ? stageRect(this.pillArtist) : null];
    }

    _setPopup(open, immediate = false) {
        const spring = this.motion.popup;
        if (open) {
            if (!this._canOpen() || this.mode === 'side_expand')
                return;
            this.popupOpen = true;
            this._setPopupTarget(true);
            if (!this.popupAttached) {
                this.motion.press.velocity = 0;
                this.popupSource = this._pillSourceRects();
                Main.layoutManager.addChrome(this.popupGroup, {affectsStruts: false, trackFullscreen: true});
                this.popupAttached = true;
            }
            if (!this.animations)
                spring.snap();
            this._layoutPopup();
            this.popupGroup.show();
            this._repaintPopupLight();
            this.seekBar.queue_repaint();
            this._nextSync = now() + 5;
            this.player?.syncPosition();
            if (!this.grab)
                this.grab = Main.pushModal(this.popup, {actionMode: Shell.ActionMode.POPUP});
            if (!this.capture)
                this.capture = global.stage.connect('captured-event', (_stage, event) => this._capture(event));
        } else {
            this.popupOpen = false;
            this._wasPopupSettled = false;
            if (this.motion.lyrics.target)
                this._setLyricsOpen(false);
            this._updateAlbumCursor();
            if (this.popupAttached)
                this.popupSource = this._pillSourceRects();
            this._setPopupTarget(false);
            this._finishSeek(false);
            this._releaseCapture();
            if (immediate || !this.animations) {
                spring.snap();
                this._detachPopup();
            }
        }
        this._wake();
    }

    _releaseCapture() {
        if (this.capture) {
            global.stage.disconnect(this.capture);
            this.capture = 0;
        }
        if (this.grab) {
            Main.popModal(this.grab);
            this.grab = null;
        }
    }

    _detachPopup(landed = false) {
        if (!this.popupAttached)
            return;
        if (this._settledRedrawId) {
            GLib.Source.remove(this._settledRedrawId);
            this._settledRedrawId = 0;
        }
        this.popupGroup.hide();
        Main.layoutManager.removeChrome(this.popupGroup);
        this.backdrop.hide();
        this.popupPointer.alpha = this.popupPointer.target = 0;
        this.panelPointer.alpha = 0;
        if (this.coverPointer.alpha > 0) {
            this.coverPointer.alpha = 0;
            this.album.queue_repaint();
        }
        this.popupLight.hide();
        this.panelLight.hide();
        this.popupAttached = false;
        this.motion.popup.snap(0);
        this.motion.lyrics.snap(0);
        this.motion.progress.visibility = 0;
        this._syncSpectrum();
        this.popupLayout = null;
        this.popupSource = null;
        this.pill.opacity = 255;
        this.pill.reactive = true;
        this._landPill(landed);
        // The popup is already gone. Hand the closing impact to the pill scale
        // so the rebound plays in the top bar (0.955 -> 1.015 -> 1).
        if (landed && this.closeStyle === 'elastic' && this.animations) {
            const press = this.motion.press;
            press.snap(0.955);
            press.target = 1;
            press.velocity = 1.8 * this.speed;
            const swell = this.motion.lift.value;
            const scale = this.hoverScale * press.value * (1 + swell * 0.075);
            this.pill.set_scale(scale, scale);
        }
        this.ripples = this.ripples.filter(ripple => ripple.side);
        if (this.text.progress < 1) {
            this.text.progress = 1;
            this.text.outgoing = null;
            this._repaintTrackText();
        }
    }

    _invalidatePopupLayout(anchor = false) {
        if (this.popupAttached) {
            const spring = this.motion.popup;
            const opening = this.popupOpen && !spring.settled;
            // Sample the pill only at a stable boundary. Recapturing mid-morph
            // reads a stale transform and the shell jumps away from the pill.
            if (anchor && !opening)
                this.popupSource = this._pillSourceRects();
            if (this.popupOpen || spring.settled)
                this.popupLayout = null;
        }
        if (this.popupAttached || this.drawerAttached)
            this._wake();
    }

    _pillPlacement(monitor) {
        const [pillX, pillY] = this.actor.get_transformed_position();
        const [pillW, pillH] = this.actor.get_transformed_size();
        const upward = pillY + pillH / 2 >= monitor.y + monitor.height / 2;
        if (upward) {
            return {
                upward, pillX, pillW, pillTop: pillY,
                available: Math.max(1, Math.floor(pillY - this.panelTopGap - monitor.y - 8)),
            };
        }
        const y = Math.round(pillY + pillH + this.panelTopGap);
        return {
            upward, y, pillX, pillW, pillTop: pillY,
            available: Math.max(1, Math.floor(monitor.y + monitor.height - y - 8)),
        };
    }

    _measurePopup() {
        const monitor = this._monitor();
        if (!monitor)
            return null;
        const [ax, , aw] = this.popupSource[0];
        const full = this.mode === 'fullsize';
        const padding = full ? this.popupSpacing : COMPACT_INSET;
        const docked = this.hostTarget !== 'panel';
        let sideDock = null;
        if (docked && this.isVerticalDock && !this._actorDestroyed) {
            const [pillX, pillY] = this.actor.get_transformed_position();
            const [pillW, pillH] = this.actor.get_transformed_size();
            const pillCenterX = pillX + pillW / 2;
            const onLeftDock = this.isVerticalDock && pillCenterX < monitor.x + Math.min(180, monitor.width * 0.18);
            const onRightDock = this.isVerticalDock && pillCenterX > monitor.x + monitor.width - Math.min(180, monitor.width * 0.18);
            if (onLeftDock || onRightDock) {
                sideDock = {
                    onLeftDock, onRightDock, pillX, pillY, pillW, pillH,
                    pillCenterY: pillY + pillH / 2,
                };
            }
        }
        const placement = docked && !sideDock ? this._pillPlacement(monitor) : null;
        let y;
        let available;
        if (sideDock) {
            available = Math.max(1, monitor.height - 16);
        } else if (!placement) {
            const [, panelY, , panelHeight] = stageRect(Main.layoutManager.panelBox);
            y = Math.round(panelY + panelHeight + this.panelTopGap);
            available = Math.floor(monitor.y + monitor.height - y - 8);
        } else {
            available = placement.available;
        }
        // The square cover and its two vertical insets together occupy one popup width.
        const lyricsTravel = full ? LYRICS_PUSH : LYRICS_HEIGHT;
        const minimumHeight = full ? 2 * padding + 100 + CONTROLS_HEIGHT + this.cardGap : COMPACT_HEIGHT;
        const maxReveal = clamp(available - minimumHeight, 0, lyricsTravel);
        const reveal = Math.round(maxReveal * this.motion.lyrics.value);
        const heightLimit = Math.min(this.expandedHeight, available - reveal);
        const width = Math.max(2 * padding + 1, Math.min(
            Math.max(full ? 240 : 320, this.expandedWidth), monitor.width - 16,
            full ? heightLimit - CONTROLS_HEIGHT - this.cardGap : Infinity));
        const anchorX = placement ? placement.pillX : ax;
        const anchorW = placement ? placement.pillW : aw;
        let x = Math.round(clamp(anchorX + (anchorW - width) / 2, monitor.x + 8,
            monitor.x + monitor.width - width - 8));
        let baseHeight = full ? width + CONTROLS_HEIGHT + this.cardGap
            : clamp(available, 1, COMPACT_HEIGHT);
        let height = baseHeight + reveal;
        if (sideDock) {
            const minY = monitor.y + 8;
            const maxY = Math.max(minY, monitor.y + monitor.height - height - 8);
            y = Math.round(clamp(sideDock.pillCenterY - height / 2, minY, maxY));
            const rawX = sideDock.onLeftDock
                ? sideDock.pillX + sideDock.pillW + this.panelTopGap
                : sideDock.pillX - width - this.panelTopGap;
            x = Math.round(clamp(rawX, monitor.x + 8,
                Math.max(monitor.x + 8, monitor.x + monitor.width - width - 8)));
        } else if (placement?.upward) {
            const bottom = Math.round(placement.pillTop - this.panelTopGap);
            y = Math.max(monitor.y + 8, bottom - height);
            const fitted = Math.max(1, bottom - y);
            if (fitted < height) {
                height = fitted;
                baseHeight = Math.max(1, height - reveal);
            }
        } else if (placement) {
            y = placement.y;
        }
        this.lyricsExtent = Math.round(lyricsTravel * this.motion.lyrics.value);
        this.popupLayout = [x, y, width, height];
        this._layoutControls(width, baseHeight, padding, full, reveal, maxReveal);
        return this.popupLayout;
    }

    _layoutPopup() {
        if (!this.popupSource)
            return;
        const monitor = this._monitor();
        if (monitor && !this._actorDestroyed) {
            const [pillX, , pillW] = stageRect(this.actor);
            const pillCenterX = pillX + pillW / 2;
            const onLeftDock = this.isVerticalDock && pillCenterX < monitor.x + Math.min(180, monitor.width * 0.18);
            const onRightDock = this.isVerticalDock && pillCenterX > monitor.x + monitor.width - Math.min(180, monitor.width * 0.18);
            const side = onLeftDock ? 'left' : onRightDock ? 'right' : '';
            if (side !== this._dockPopupSide) {
                this._dockPopupSide = side;
                this.popupLayout = null;
            }
        }
        const lyricsTravel = this.mode === 'fullsize' ? LYRICS_PUSH : LYRICS_HEIGHT;
        if (this.lyricsExtent !== Math.round(lyricsTravel * this.motion.lyrics.value))
            this.popupLayout = null;
        const finalRect = this.popupLayout ?? this._measurePopup();
        if (!finalRect)
            return;
        const [x, y, width, height] = finalRect;
        const [sourceRect, sourceArt, sourceTitle, sourceArtist] = this.popupSource;
        const spring = this.motion.popup;
        const settled = this.popupOpen && spring.settled;
        const justSettled = settled && !this._wasPopupSettled;
        if (justSettled)
            spring.snap();
        // Floor the morph at the pill. Negative spring progress must not
        // extrapolate the shell back open or above the top screen edge.
        const p = Math.max(0, popupProgress(spring.value));
        const layerProgress = this.popupOpen
            ? (p >= 1 ? 1 + (p - 1) / 0.66 : clamp((p - 0.34) / 0.66, 0, 1))
            : p;
        const controlsOpacity = this.popupOpen ? smootherstep(p) : smootherstep((p - 0.06) / 0.50);
        const lag = clamp(spring.velocity / (8 * this.speed), -1, 1);
        const deform = lag * 0.034 * smoothstep(p / 0.18);
        const [sx, sy, w, h] = interpolateRect(sourceRect, finalRect, p);
        const morphScaleX = w / width * (1 + deform);
        const morphScaleY = h / height * (1 - deform * 0.62);
        const shellX = sx + (w - width * morphScaleX) / 2;
        const shellY = sy;
        const seekScale = this.motion.seek.value;
        const morphW = width * morphScaleX;
        const morphH = height * morphScaleY;
        // Seek compression scales the whole shell around its center, including
        // the cover, lyrics, and control card as one object.
        this.popupGroup.set_position(
            shellX + morphW * (1 - seekScale) / 2,
            shellY + morphH * (1 - seekScale) / 2);
        this.popupGroup.set_scale(seekScale, seekScale);
        this.body.set_scale(morphScaleX, morphScaleY);
        // Paint the shell in current logical pixels so unequal X/Y scales cannot stretch its corners.
        for (const actor of [this.popupGroup, this.popup, this.backdrop, this.popupSurface,
            this.popupCapsule, this.popupLight])
            actor.set_size(morphW, morphH);
        const pillRadius = Math.min(sourceRect[2], sourceRect[3]) / 2;
        const sourceScaledRadius = pillRadius * Math.min(morphW / sourceRect[2], morphH / sourceRect[3]);
        const shellRadius = mix(sourceScaledRadius, this.outerG2Radius, p);
        if (this.shellRadius !== shellRadius) {
            this.shellRadius = this.backdrop.cornerRadius = shellRadius;
            this.popupSurface.queue_repaint();
            this.popupCapsule.queue_repaint();
            if (this.popupLight.visible)
                this.popupLight.queue_repaint();
        }
        const shellBlend = smoothstep(p / 0.32);
        this.backdrop.circular = this.mode !== 'fullsize';
        this.backdrop.visible = this.material !== 'mica_like' && spring.value > POPUP_BLUR_THRESHOLD;
        // The real pill stays hidden until the shell has reached it, so its
        // artwork cannot sit on top of the morphing popup.
        const hidePill = !this.popupOpen || spring.value > POPUP_LAND_THRESHOLD;
        this.pill.opacity = hidePill ? 0 : 255;
        this.pill.reactive = !hidePill;
        this.popup.opacity = hidePill ? 255 : 0;
        this.popupCapsule.opacity = Math.round(255 * (1 - shellBlend));
        this.popupSurface.opacity = Math.round(255 * shellBlend);
        this.popupLight.opacity = Math.round(255 * shellBlend);
        const moveElement = (actor, source, target, progress = p, offsetY = 0) => {
            const destination = [x + target[0], y + target[1], target[2], target[3]];
            const rect = interpolateRect(source ?? destination, destination, progress);
            actor.set_translation((rect[0] - shellX) / morphScaleX - target[0],
                (rect[1] - shellY) / morphScaleY - target[1] + offsetY, 0);
            actor.set_scale(Math.max(1, rect[2]) / (target[2] * morphScaleX),
                Math.max(1, rect[3]) / (target[3] * morphScaleY));
        };
        moveElement(this.albumButton, sourceArt, this.targetArt);
        moveElement(this.trackLines[0].row, sourceTitle, this.targetLines[0]);
        moveElement(this.trackLines[1].row, sourceArtist, this.targetLines[1]);
        const controlsLag = clamp(p - layerProgress, 0, 0.40) * (this.mode === 'fullsize' ? 88 : 58);
        moveElement(this.controls, sourceRect, this.targetPanel, layerProgress, controlsLag);
        const coverRadius = mix(this._pillCoverRadius() * this.targetArt[2] / this._scaled(PILL_ART_SIZE), this.innerG2Radius, p);
        if (this.coverRadius !== coverRadius) {
            this.coverRadius = coverRadius;
            this.album.queue_repaint();
        }
        const panelSourceRadius = pillRadius * Math.min(this.targetPanel[2] / sourceRect[2],
            this.targetPanel[3] / sourceRect[3]);
        const panelRadius = mix(panelSourceRadius, this.cardG2Radius, layerProgress);
        if (this.panelRadius !== panelRadius) {
            this.panelRadius = panelRadius;
            this.controlSurface.queue_repaint();
            if (this.panelLight.visible)
                this.panelLight.queue_repaint();
        }
        const textBlend = smoothstep(p / 0.38);
        this._animateTrackText(textBlend);
        if (settled && this.motion.seek.settled && this.text.progress >= 1)
            this._restTrackLabels();
        this.controls.opacity = this.lyricsClip.opacity = Math.round(255 * controlsOpacity);
        this._updateTransportLight();
        if (justSettled && !this._settledRedrawId) {
            // Sample the settled backdrop in a fresh frame after the morph frame finishes.
            this._settledRedrawId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._settledRedrawId = 0;
                if (this._wasPopupSettled)
                    this.popupGroup.queue_redraw();
                return GLib.SOURCE_REMOVE;
            });
        }
        this._wasPopupSettled = settled;
    }

    _restTrackLabels() {
        for (const {row, source, current, outgoing} of this.trackLines) {
            row.set_scale(1, 1);
            source.set_scale(1, 1);
            current.set_scale(1, 1);
            outgoing.set_scale(1, 1);
            outgoing.opacity = 0;
            outgoing.visible = false;
            outgoing.translation_x = 0;
            current.translation_x = 0;
        }
    }

    _hideOutgoingTrackLabels() {
        this.text.outgoing = null;
        this.text.progress = 1;
        for (const [index, {source, current, outgoing}] of this.trackLines.entries()) {
            outgoing.opacity = 0;
            outgoing.visible = false;
            outgoing.translation_x = 0;
            outgoing.set_scale(1, 1);
            current.translation_x = 0;
            current.set_scale(1, 1);
            source.set_scale(1, 1);
            if (this.popupOpen) {
                source.opacity = 0;
                current.opacity = index === 0 ? 255 : POPUP_ARTIST_OPACITY;
            }
        }
    }

    _animateTrackText(blend) {
        const open = blend >= 1;
        const p = this.text.progress;
        const swapping = !!this.text.outgoing && p < 1;
        const slide = (this.mode === 'fullsize' ? 28 : 21) * this.text.direction;
        for (const [index, {source, outgoing, current}] of this.trackLines.entries()) {
            const alpha = index === 0 ? 255 : POPUP_ARTIST_OPACITY;
            const incomingMix = swapping
                ? cosineEase(index === 0 ? (p - 0.02) / 0.92 : (p - 0.28) / 0.70) : blend;
            const outgoingMix = swapping
                ? cosineEase(index === 0 ? (p + 0.02) / 0.84 : (p - 0.12) / 0.80) : 1;
            // The pill clone is only the morph source. Once the shell is open,
            // a hidden pill stops repainting and the clone would keep the old title.
            // On close, hold it until the shell is pill-sized so the two titles
            // cannot ghost at different scales mid-flight.
            const showSource = !open && !swapping && (this.popupOpen || blend <= 0.18);
            source.opacity = showSource ? Math.round(255 * (1 - blend)) : 0;
            source.set_scale(1, 1);
            source.translation_x = 0;
            current.opacity = Math.round(alpha * incomingMix);
            current.translation_x = swapping ? slide * (1 - incomingMix) : 0;
            current.set_scale(1, 1);
            // Drop the outgoing line as soon as it finishes so it cannot sit on the new one.
            if (outgoingMix < 1) {
                outgoing.visible = true;
                outgoing.opacity = Math.round(alpha * (1 - outgoingMix));
                outgoing.translation_x = -slide * outgoingMix;
                outgoing.set_scale(1, 1);
            } else {
                outgoing.visible = false;
                outgoing.opacity = 0;
                outgoing.translation_x = 0;
                outgoing.set_scale(1, 1);
            }
        }
    }

    _layoutControls(width, baseHeight, effectivePadding, full, reveal, maxReveal) {
        const height = baseHeight + reveal;
        const contentWidth = full ? width - 2 * effectivePadding : width;
        const artSize = full ? contentWidth : 56;
        const controlHeight = full ? CONTROLS_HEIGHT : baseHeight;
        this.outerG2Radius = squircleRadius(width, baseHeight, this.corner);
        this.innerG2Radius = this.coverCornerRadius > 0
            ? Math.min(this.coverCornerRadius, artSize / 2)
            : squircleRadius(artSize, artSize, this.corner);
        this.cardG2Radius = this.cardCornerRadius > 0
            ? Math.min(this.cardCornerRadius, Math.min(contentWidth, controlHeight) / 2)
            : this.outerG2Radius;
        this.causticExtent = this.causticEnabled && full && !this.dark && this.material === 'liquid_glass'
            ? PANEL_CAUSTIC_EXTENT : 0;
        place(this.body, 0, 0, width, height + this.causticExtent);
        place(this.trackText, 0, 0, width, height);
        const controlY = full ? effectivePadding + artSize + this.cardGap + reveal : 0;
        this.targetArt = [effectivePadding, effectivePadding, artSize, artSize];
        place(this.albumButton, ...this.targetArt);
        this.album.set_size(artSize, artSize);
        const lyricsInset = effectivePadding + TEXT_PADDING;
        const lyricsWidth = Math.max(1, width - 2 * lyricsInset);
        const lyricsGap = full ? 0 : effectivePadding;
        const lyricsY = full ? controlY - reveal : baseHeight + lyricsGap;
        const clipHeight = full ? reveal : reveal - 2 * lyricsGap;
        const lyricsActorHeight = full ? maxReveal : maxReveal - 2 * lyricsGap;
        this.lyricsClip.visible = clipHeight > 0;
        place(this.lyricsClip, lyricsInset, lyricsY, lyricsWidth, clipHeight);
        place(this.lyricsPane.actor, 0, 0, lyricsWidth, lyricsActorHeight);
        this.targetPanel = [full ? effectivePadding : 0, controlY, contentWidth, controlHeight];
        place(this.controls, ...this.targetPanel);
        place(this.controlSurface, 0, 0, contentWidth, controlHeight + this.causticExtent);
        place(this.panelLight, 0, 0, contentWidth, controlHeight);
        this.controlSurface.visible = full || this.material === 'liquid_glass' ||
            this.material === 'transparent' || this.material === 'transparent_borderless';
        const textX = effectivePadding + (full ? TEXT_PADDING : artSize + 12);
        const textWidth = Math.max(1, width - effectivePadding - (full ? TEXT_PADDING : 0) - textX);
        const titleY = full ? 13 : 22;
        const titleHeight = 24 * this.titleFontSize / 16;
        const artistY = full ? 37 : 46;
        const artistHeight = (full ? 21 : 20) * this.artistFontSize / 13;
        this.targetLines = [
            [textX, controlY + titleY, textWidth, titleHeight],
            [textX, controlY + artistY, textWidth, artistHeight],
        ];
        for (const [index, {row, source, current, outgoing}] of this.trackLines.entries()) {
            const rect = this.targetLines[index];
            place(row, ...rect);
            place(current, 0, 0, rect[2], rect[3]);
            place(outgoing, 0, 0, rect[2], rect[3]);
            place(source, 0, 0, rect[2], rect[3]);
        }
        const timeInset = full ? TEXT_PADDING : effectivePadding;
        const durLen = Math.max(4, this.duration.text.length);
        const timeWidth = full ? 78 : Math.max(28, Math.ceil((durLen * 6.5) / 4) * 4);
        const timeY = full ? 73 : 88;
        place(this.elapsed, timeInset, timeY, timeWidth, 16);
        place(this.durationBox, contentWidth - timeInset - timeWidth, timeY, timeWidth, 16);
        const trackX = full ? TEXT_PADDING : timeInset + timeWidth + 8;
        const trackY = full ? 67 : 94;
        this.trackHeight = full ? this.trackThickness : 4 * this.trackThickness / PROGRESS_TRACK_HEIGHT;
        const seekHeight = 72;
        const seekX = trackX - PROGRESS_INSET;
        const seekY = trackY + (this.trackHeight - seekHeight) / 2;
        const seekWidth = contentWidth - 2 * seekX;
        this.seekBar.set_position(seekX, seekY);
        this.seekBar.set_size(Math.max(1, seekWidth), seekHeight);
        place(this.seekHit, trackX, seekY + (seekHeight - SEEK_HIT_HEIGHT) / 2,
            contentWidth - 2 * trackX, SEEK_HIT_HEIGHT);
        const buttonSize = full ? TRANSPORT_SIZE : COMPACT_TRANSPORT_SIZE;
        const transportY = full ? 92 : controlHeight - 56 + (44 - buttonSize) / 2;
        const spectrumWidth = Math.min(contentWidth - 2 * TEXT_PADDING, 132);
        place(this.cardSpectrum, (contentWidth - spectrumWidth) / 2,
            controlHeight - 13, spectrumWidth, 9);
        const spacing = clamp((contentWidth - 3 * buttonSize) / 2, 0, full ? 4 : 12);
        const step = buttonSize + spacing;
        const endInset = full ? spacing / 2 : 0;
        const rowWidth = 2 * step + buttonSize + 2 * endInset;
        this.transportRow.set_position((contentWidth - rowWidth) / 2, transportY);
        this.transportRow.set_size(rowWidth, buttonSize);
        for (const [index, button] of this.popupButtons.entries()) {
            button.actor.set_size(buttonSize, buttonSize);
            button.glyph.set_size(buttonSize, buttonSize);
            button.actor.set_position(endInset + index * step, 0);
        }
    }

    _capture(event) {
        const type = event.type();
        const mousePress = type === Clutter.EventType.BUTTON_PRESS;
        const touchPress = type === Clutter.EventType.TOUCH_BEGIN;
        if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
            this._setPopup(false);
            return Clutter.EVENT_STOP;
        }
        if (this.scrub) {
            const touch = this.scrub.touch;
            const matches = touch && event.get_event_sequence() === this.scrub.sequence;
            if ((!touch && type === Clutter.EventType.MOTION) ||
                (matches && type === Clutter.EventType.TOUCH_UPDATE)) {
                this._scrubAt(...event.get_coords());
                return Clutter.EVENT_STOP;
            }
            if ((!touch && type === Clutter.EventType.BUTTON_RELEASE && event.get_button() === 1) ||
                (matches && (type === Clutter.EventType.TOUCH_END || type === Clutter.EventType.TOUCH_CANCEL))) {
                const cancelled = type === Clutter.EventType.TOUCH_CANCEL;
                if (!cancelled)
                    this._scrubAt(...event.get_coords());
                this._finishSeek(!cancelled);
                return Clutter.EVENT_STOP;
            }
            if (mousePress || touchPress)
                return Clutter.EVENT_STOP;
        }
        if (mousePress || touchPress) {
            const [x, y] = event.get_coords();
            if (!pointInside(this.popup, x, y)) {
                this._setPopup(false);
                return Clutter.EVENT_STOP;
            }
            if (this.player?.canSeek && this.motion.popup.value >= 0.74 &&
                (touchPress || event.get_button() === 1) && pointInside(this.seekHit, x, y)) {
                this.scrub = {player: this.player, track: this.player.track, touch: touchPress,
                    sequence: touchPress ? event.get_event_sequence() : null, position: 0};
                this.motion.seek.setDragging(true);
                this._scrubAt(x, y);
                return Clutter.EVENT_STOP;
            }
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _scrubAt(x, y) {
        const point = localPoint(this.seekBar, x, y);
        if (!point)
            return;
        this.scrub.position = clamp((point.x - PROGRESS_INSET) / Math.max(1, this.seekBar.width - 2 * PROGRESS_INSET), 0, 1);
        this._wake();
    }

    _finishSeek(commit) {
        const scrub = this.scrub;
        if (!scrub)
            return;
        this.scrub = null;
        this.motion.seek.setDragging(false);
        if (commit && scrub.player === this.player)
            scrub.player.seek(scrub.position * scrub.track.length, scrub.track);
        this._wake();
    }

    _seekKey(event) {
        const player = this.player;
        if (!player?.canSeek)
            return Clutter.EVENT_PROPAGATE;
        const position = player.position();
        const targets = {
            [Clutter.KEY_Left]: position - 5e6, [Clutter.KEY_Down]: position - 5e6,
            [Clutter.KEY_Right]: position + 5e6, [Clutter.KEY_Up]: position + 5e6,
            [Clutter.KEY_Home]: 0, [Clutter.KEY_End]: player.track.length,
        };
        const target = targets[event.get_key_symbol()];
        if (target === undefined)
            return Clutter.EVENT_PROPAGATE;
        player.seek(target);
        this._wake();
        return Clutter.EVENT_STOP;
    }

    _moveButtonLights(buttons, x, y) {
        if (!this.pointerLight)
            return;
        for (const button of buttons) {
            const point = button.actor.hover ? localPoint(button.actor, x, y) : null;
            if (point) {
                Object.assign(button.pointer, point, {target: 1});
                button.glyph.queue_repaint();
            } else {
                button.pointer.target = 0;
            }
        }
        this._wake();
    }

    _updateDrawer() {
        if (this.closed || this.mode !== 'side_expand')
            return;
        const visible = !this.drawerDismissed && this._canOpen() &&
            (this.drawerPinned || this.pill.hover || this.drawer.hover);
        if (visible) {
            this.drawerCloseAt = 0;
            this.motion.drawer.target = 1;
            if (!this.drawerAttached) {
                this.drawerAttached = true;
                this._adoptDrawer();
                if (!this.animations)
                    this.motion.drawer.snap();
                this._layoutDrawer();
                this.drawer.show();
            }
        } else if (this.drawerAttached && this.motion.drawer.target === 1) {
            this.drawerCloseAt ||= now() + 0.11;
        }
        if (visible || this.drawerAttached)
            this._wake();
    }

    _adoptDrawer() {
        const chrome = !!this.isVerticalDock;
        if (chrome) {
            if (this.drawer.get_parent?.() === this.actor)
                this.actor.remove_child(this.drawer);
            if (!this._drawerChrome) {
                Main.layoutManager.addTopChrome(this.drawer, {affectsStruts: false, trackFullscreen: true});
                this._drawerChrome = true;
            }
            return;
        }
        if (this._drawerChrome) {
            try {
                Main.layoutManager.removeChrome(this.drawer);
            } catch (e) {
                // The overlay was already dropped with the actor.
            }
            this._drawerChrome = false;
        }
        if (this.drawer.get_parent?.() !== this.actor)
            this.actor.add_child(this.drawer);
    }

    _releaseDrawer() {
        if (this._drawerChrome) {
            try {
                Main.layoutManager.removeChrome(this.drawer);
            } catch (e) {
                // The overlay was already dropped with the actor.
            }
            this._drawerChrome = false;
            return;
        }
        if (this.drawer.get_parent?.() === this.actor) {
            try {
                this.actor.remove_child(this.drawer);
            } catch (e) {
                // The slot is already tearing down.
            }
        }
    }

    _drawerFit(height, room, unified = false) {
        // 3×23px buttons and 6px gaps. The outer pad clears the stadium cap.
        let buttonSize = Math.min(this._scaled(DRAWER_TRANSPORT_SIZE), Math.max(1, height - this._scaled(2)));
        const gap = this._scaled(6) * buttonSize / this._scaled(DRAWER_TRANSPORT_SIZE);
        const pad = this._scaled(5) * buttonSize / this._scaled(DRAWER_TRANSPORT_SIZE);
        const capPad = unified
            ? Math.max(pad, this._scaled(8) * buttonSize / this._scaled(DRAWER_TRANSPORT_SIZE))
            : pad;
        const fullWidth = pad + capPad + buttonSize * 3 + gap * 2;
        const maxWidth = Math.max(1, Math.min(fullWidth, room));
        const fit = maxWidth / fullWidth;
        return {
            maxWidth,
            buttonSize: buttonSize * fit,
            buttonGap: gap * fit,
            buttonPad: pad * fit,
            capPad: capPad * fit,
        };
    }

    _layoutDrawer() {
        const monitor = this._monitor();
        if (!monitor)
            return false;
        if (this.drawerAttached)
            this._adoptDrawer();
        const [actorX, actorY] = this.actor.get_transformed_position();
        const contentWidth = Math.round(this.motion.pillWidth.value);
        const expanded = !this.isVerticalDock && this.pill.width > contentWidth + 1;
        const contentShift = expanded && this.drawerDirection < 0 ? this.pill.width - contentWidth : 0;
        const x = actorX + this.pill.x + contentShift;
        const y = actorY + this.pill.y;
        const w = expanded ? contentWidth : this.pill.width;
        const h = this.pill.height;
        const left = x - monitor.x;
        const right = monitor.x + monitor.width - x - w;
        const edge = 8;
        const pillCenterX = x + w / 2;
        const onLeftDock = this.isVerticalDock && pillCenterX < monitor.x + Math.min(180, monitor.width * 0.18);
        const onRightDock = this.isVerticalDock && pillCenterX > monitor.x + monitor.width - Math.min(180, monitor.width * 0.18);
        const direction = onLeftDock ? 1 : onRightDock ? -1
            : right <= edge && left > right ? -1
            : left <= edge && right > left ? 1
            : (right >= left ? 1 : -1);
        if (this.drawerDirection !== direction) {
            this.drawerDirection = direction;
            this.drawerSurface.queue_repaint();
            this.drawerLight.queue_repaint();
            this.pillSurface.queue_repaint();
            this.pillLight.queue_repaint();
        }
        const spring = this.motion.drawer;
        const p = clamp(spring.value, 0, 1.10);
        const inline = !this.isVerticalDock;
        const unified = inline && this.mode === 'side_expand';
        const room = Math.max(1, direction === 1 ? right : left);
        const slotHeight = inline
            ? Math.max(1, Math.round(this.vinyl ? this._scaled(VINYL_SIZE) : this.pillHeight))
            : Math.max(1, h);
        const fit = this._drawerFit(slotHeight, room, unified);
        const span = Math.max(1, fit.maxWidth * p);
        let drawerX = direction === 1 ? x + w : x - span;
        let drawerY = y;
        let drawerW = span;
        let drawerH = slotHeight;
        if (inline) {
            const pillWidth = Math.round(this.motion.pillWidth.value);
            const drawerWidth = Math.round(fit.maxWidth * p);
            const total = pillWidth + drawerWidth;
            const shift = direction === -1 ? drawerWidth : 0;
            this.actor.set_size(total, slotHeight);
            this.pill.set_position(0, 0);
            this._placePillContent(shift, pillWidth, total, slotHeight);
            drawerW = Math.max(drawerWidth, 1);
            drawerH = slotHeight;
            drawerY = 0;
            drawerX = direction === -1 ? 0 : pillWidth;
            if (!spring.settled)
                this.actor.queue_relayout();
        }
        this.drawerSurface.visible = !unified;
        this.drawerLight.visible = !unified;
        place(this.drawer, drawerX, drawerY, drawerW, drawerH);
        place(this.drawerSurface, 0, 0, fit.maxWidth, drawerH);
        place(this.drawerLight, 0, 0, fit.maxWidth, drawerH);
        place(this.drawerSpectrum, 8, drawerH - 6, drawerW - 16, 4);
        this.drawerSurface.scale_x = this.drawerLight.scale_x = drawerW / fit.maxWidth;
        this.drawer.opacity = Math.round(clamp(p / 0.22, 0, 1) * 255);
        const transport = this._scaled(DRAWER_TRANSPORT_SIZE);
        for (const [index, button] of this.drawerButtons.entries()) {
            const distance = direction === 1 ? index : 2 - index;
            const delay = 0.075 * distance;
            const local = clamp((spring.value - delay) / (1 - delay), 0, 1);
            const launch = -(1.8 + distance * 5.8) * (1 - smootherstep(local ** 1.38));
            const offset = fit.buttonPad + distance * (fit.buttonSize + fit.buttonGap) + launch;
            const buttonX = direction === 1 ? offset : drawerW - fit.buttonSize - offset;
            button.layoutScale = fit.buttonSize / transport;
            place(button.actor, buttonX - (transport - fit.buttonSize) / 2,
                (drawerH - transport) / 2, transport, transport);
            this._applyButtonScale(button);
            button.actor.opacity = Math.round(smootherstep(local) * 255);
        }
        return true;
    }

    _detachDrawer() {
        if (!this.drawerAttached)
            return;
        this.drawerAttached = false;
        this._syncSpectrum();
        this.drawer.hide();
        this._releaseDrawer();
        this.ripples = this.ripples.filter(ripple => !ripple.side);
        if (!this.isVerticalDock && !this._actorDestroyed)
            this._layoutPill();
    }

    _closeOverlays(immediate) {
        this._setPopup(false, immediate);
        this.drawerPinned = false;
        this.drawerCloseAt = 0;
        this.motion.drawer.target = 0;
        if (immediate) {
            this.drawerDismissed = this.drawerAttached;
            this.motion.drawer.snap();
            this._detachDrawer();
        }
    }

    _progressStyle() {
        if (!this.comet)
            return 'minimal';
        return this.progressStyle || 'comet';
    }

    _animateProgress(style = this._progressStyle()) {
        if (!this.animations || !this.popupAttached || style === 'minimal')
            return false;
        if (style === 'comet' || style === 'spindle')
            return !!((this.player?.playing && !this.scrub) || this.motion.progress.visibility > 0);
        return true;
    }

    _popupLanded() {
        const popup = this.motion.popup;
        if (popup.target !== 0)
            return false;
        // Elastic lands on the downward stroke, the moment the shell meets the
        // pill. The rebound is handed to the pill scale instead of reopening.
        if (this.closeStyle === 'elastic')
            return popup.value <= 0.001 && popup.velocity <= 0;
        return popup.value <= POPUP_LAND_THRESHOLD;
    }

    _landPill(animated) {
        const {press, lift} = this.motion;
        press.snap(1);
        this.pill.set_pivot_point(0.5, 0.5);
        this.hoverScale = 1;
        this._holdRestScale = true;
        if (animated && this.postLandingSwell && this.animations) {
            lift.value = 1;
            lift.velocity = 1.6 * this.speed;
            lift.target = 0;
        } else {
            lift.snap(0);
        }
        const swell = lift.value;
        this.pill.translation_y = swell * -8;
        this.pill.set_scale(1 + swell * 0.075, 1 + swell * 0.075);
    }

    _makeSpectrum() {
        return canvas((cr, w, h) => drawSpectrum(cr, w, h, this.cava.levels, this._renderArt(), this.dark),
            {reactive: false, visible: false});
    }

    _syncSpectrum() {
        if (this.closed)
            return;
        const playing = !!(this.cavaEnabled && this.player?.playing && this.actor.mapped);
        this.pillSpectrum.visible = playing && this.cavaPlacement !== 'card' &&
            !this.popupAttached && !this.isVerticalDock;
        this.cardSpectrum.visible = playing && this.cavaPlacement !== 'pill' && !!this.popupAttached;
        this.drawerSpectrum.visible = playing && this.cavaPlacement !== 'pill' && !!this.drawerAttached;
        this.cava.setActive(this.pillSpectrum.visible || this.cardSpectrum.visible || this.drawerSpectrum.visible,
            this.cavaBars, this.cavaSensitivity);
    }

    _updateTransportLight() {
        const previous = this.cometLight;
        const {position, visibility: strength} = this.motion.progress;
        const reveal = this.dark ? 0 : this.controls.opacity / 255;
        const length = Math.max(0, this.seekBar.width - 2 * PROGRESS_INSET);
        const played = position * length;
        const style = this._progressStyle();
        const visible = Math.max(strength, reveal) > 0.001 && length >= this.trackHeight && played >= 0.5;
        this.cometLight = visible && (style === 'comet' || style === 'spindle')
            ? {headX: PROGRESS_INSET + played, strength, reveal,
                color: cometVividColor(this._renderArt(), this.dark, played)}
            : null;
        if (this.cometLight || previous) {
            for (const button of this.popupButtons)
                button.glyph.queue_repaint();
        }
    }

    _tickProgress(dt, time) {
        const progress = this.motion.progress;
        const target = this._paintTime(time);
        const style = this._progressStyle();
        const keepAnimating = this._animateProgress(style);
        let changed;
        if (this.animations) {
            // A fading wake needs more frames even after playback has stopped.
            const showWake = this.popupAttached && this.player?.playing && (style === 'comet' || style === 'spindle');
            changed = progress.advance(target, dt, this.seekBar.width, !!this.scrub,
                showWake, this.speed, keepAnimating);
        } else {
            changed = progress.position !== target || progress.visibility > 0;
            progress.snap(target);
        }
        if (this.popupAttached && (this.player?.playing || changed || keepAnimating || this._lastProgressStyle !== style))
            this.seekBar.queue_repaint();
        this._lastProgressStyle = style;
        return this.popupAttached && (progress.position !== target || !!this.scrub || keepAnimating);
    }

    _paintTime(time) {
        const length = this.player?.track.length ?? 0;
        const position = this.scrub ? this.scrub.position * length : this.player?.position(time * 1e6) ?? 0;
        const fraction = length ? clamp(position / length, 0, 1) : 0;
        if (!this.popupAttached)
            return fraction;
        if (this.motion.lyrics.target)
            this.lyricsPane.updatePosition(position, this.animations);
        const elapsed = formatTime(position);
        const duration = length ? formatTime(length) : '–:––';
        if (elapsed !== this.elapsed.text || duration !== this.duration.text) {
            if (this.mode !== 'fullsize' && duration.length !== this.duration.text.length)
                this.popupLayout = null;
            this.elapsed.text = elapsed;
            this.duration.text = duration;
            this.seekHit.set_accessible_name(length
                ? `Playback position, ${elapsed} of ${duration}` : 'Playback position');
        }
        return fraction;
    }

    _setPopupTarget(open) {
        const {popup} = this.motion;
        const speed = this.speed ?? 1;
        popup.target = open ? 1 : 0;
        const closeRate = open ? 1 : CLOSE_SPEED_MULTIPLIER;
        const omega = Math.sqrt(this.springStiffness) * speed * closeRate;
        popup.stiffness = omega * omega;
        if (open) {
            popup.damping = this.elastic ? this.springDamping * speed : 2 * omega;
            return;
        }
        popup.damping = this.closeStyle === 'elastic' ? this.springDamping * speed * closeRate : 48 * speed;
    }

    _configureSprings() {
        const {press, drawer, pillWidth, artistRow, lift} = this.motion;
        const speed = this.speed;
        const scaleLimit = TRANSPORT_SCALE_VELOCITY_LIMIT * speed;
        const shiftLimit = TRANSPORT_SHIFT_VELOCITY_LIMIT * speed;
        this._setPopupTarget(!!this.popupOpen);
        this.motion.lyrics.setCriticalFrequency(20 * speed);
        pillWidth.setCriticalFrequency(19 * speed);
        artistRow.setCriticalFrequency(19 * speed);
        press.stiffness = 1250 * speed * speed;
        press.damping = 48 * speed;
        drawer.stiffness = 205 * speed * speed;
        drawer.damping = 20.5 * speed;
        lift.stiffness = 420 * speed * speed;
        lift.damping = 16 * speed;
        for (const button of [...this.popupButtons, ...this.drawerButtons]) {
            button.scale.stiffness = 520 * speed * speed;
            button.scale.damping = 26 * speed;
            button.shift.stiffness = 455 * speed * speed;
            button.shift.damping = 24 * speed;
            button.scale.velocity = clamp(button.scale.velocity, -scaleLimit, scaleLimit);
            button.shift.velocity = clamp(button.shift.velocity, -shiftLimit, shiftLimit);
        }
    }

    _stepLight(pointer, dt) {
        const previous = pointer.alpha;
        pointer.alpha = this.animations
            ? mix(previous, pointer.target, 1 - Math.exp(-22 * dt)) : pointer.target;
        if (Math.abs(pointer.alpha - pointer.target) < 0.005)
            pointer.alpha = pointer.target;
        return previous !== pointer.alpha;
    }

    _stepPopupLight(dt) {
        const pointer = this.popupPointer;
        const cover = this.coverPointer;
        let point = null;
        let panelMoved = false;
        let coverMoved = false;
        if (this.pointerLight && this.popupOpen) {
            const [x, y] = global.get_pointer();
            point = pointInside(this.popup, x, y);
            const panelPoint = point && localPoint(this.controls, x, y);
            if (panelPoint && (panelPoint.x !== this.panelPointer.x || panelPoint.y !== this.panelPointer.y)) {
                Object.assign(this.panelPointer, panelPoint);
                panelMoved = true;
            }
            const coverPoint = point && localPoint(this.album, x, y);
            if (coverPoint && (coverPoint.x !== cover.x || coverPoint.y !== cover.y)) {
                Object.assign(cover, coverPoint);
                coverMoved = true;
            }
        }
        pointer.target = point ? 1 : 0;
        const moved = !!point && (point.x !== pointer.x || point.y !== pointer.y);
        if (moved)
            Object.assign(pointer, point);
        const faded = this._stepLight(pointer, dt);
        this.panelPointer.alpha = pointer.alpha;
        if (faded || coverMoved) {
            cover.alpha = pointer.alpha;
            this.album.queue_repaint();
        }
        return faded || moved || panelMoved;
    }

    _applyButtonScale(button) {
        const scale = button.layoutScale * button.scale.value;
        button.actor.set_scale(scale, scale);
    }

    _stepButtons(buttons, dt) {
        const scaleLimit = TRANSPORT_SCALE_VELOCITY_LIMIT * this.speed;
        const shiftLimit = TRANSPORT_SHIFT_VELOCITY_LIMIT * this.speed;
        let active = false;
        for (const button of buttons) {
            if (this.animations) {
                substep(dt, step => {
                    button.scale.step(step);
                    button.shift.step(step);
                    button.scale.velocity = clamp(button.scale.velocity, -scaleLimit, scaleLimit);
                    button.shift.velocity = clamp(button.shift.velocity, -shiftLimit, shiftLimit);
                });
            } else {
                button.scale.snap();
                button.shift.snap();
                button.shake = Infinity;
            }
            let shake = 0;
            const frequency = Math.sqrt(1100) * this.speed;
            if (button.shake < 3 * TAU / frequency) {
                shake = Math.sin(button.shake * frequency) * 1.8;
                button.shake += dt;
                active = true;
            }
            this._applyButtonScale(button);
            button.actor.translation_x = clamp(button.shift.value + shake, button.shift.min, button.shift.max);
            const lit = this._stepLight(button.pointer, dt);
            if (lit)
                button.glyph.queue_repaint();
            active ||= !button.scale.settled || !button.shift.settled || lit;
        }
        return active;
    }

    _queuePopupRedraw() {
        // Background blur samples the whole footprint even for a small child repaint.
        if (this.backdrop?.mapped)
            this.popupGroup.queue_redraw();
    }

    _wake() {
        if (this.closed || !this.speed)
            return;
        this._syncSpectrum();
        if (!this.actor.mapped)
            return;
        this._queuePopupRedraw();
        if (!this.timeline) {
            this.timeline = new Clutter.Timeline({actor: this.actor, duration: 1000, repeat_count: -1});
            this._connect(this.timeline, 'new-frame', () => {
                const time = now();
                const dt = Math.max(0, time - this.lastTick);
                this.lastTick = time;
                if (!this._tick(dt, time))
                    this.timeline.stop();
            });
        }
        if (!this.timeline.is_playing()) {
            this.lastTick = now();
            this.timeline.start();
        }
    }

    _tick(dt, time) {
        const {popup, press, drawer, disc, seek, lift} = this.motion;
        const speed = this.speed;
        const playing = !!this.player?.playing;
        const playbackVisible = playing && (this.pill.mapped || this.popup.mapped);
        if (this.cava.advance(dt, this.cavaSmoothing)) {
            for (const area of [this.pillSpectrum, this.cardSpectrum, this.drawerSpectrum]) {
                if (area.mapped)
                    area.queue_repaint();
            }
        }
        if (this.drawerCloseAt && time >= this.drawerCloseAt) {
            this.drawerCloseAt = 0;
            drawer.target = 0;
        }
        const {pillWidth, artistRow} = this.motion;
        const previousWidth = Math.round(pillWidth.value);
        const previousRow = artistRow.value;
        if (this.pillMetricsDirty)
            this._retargetPill();
        const hover = this.pill.hover ? this.hoverAmount : 1;
        // Keep the source pose still during transfer, including a mid-flight reversal.
        const transferring = this.popupAttached && (!this.popupOpen || !popup.settled);
        const lifting = !lift.settled;
        if (!transferring) {
            if (this._holdRestScale || lifting) {
                // Land at rest size. A hover lerp here reads as a second swell.
                this.hoverScale = 1;
                if (this._holdRestScale && !this.pill.hover && !lifting)
                    this._holdRestScale = false;
            } else {
                this.hoverScale = this.animations
                    ? mix(this.hoverScale, hover, 1 - Math.exp(-this.hoverLerp * dt)) : 1;
                if (Math.abs(this.hoverScale - hover) < 0.001 || !this.animations)
                    this.hoverScale = this.animations ? hover : 1;
            }
        }
        const linearClose = this.closeStyle === 'linear' && popup.target === 0;
        if (this.animations) {
            substep(dt, step => {
                if (linearClose) {
                    const rate = LINEAR_CLOSE_RATE * speed * CLOSE_SPEED_MULTIPLIER;
                    popup.value = Math.max(0, popup.value - rate * step);
                    popup.velocity = popup.value === 0 ? 0 : -rate;
                } else {
                    popup.step(step);
                }
                this.motion.lyrics.step(step);
                if (popup.target === 0 && this._popupLanded())
                    popup.snap();
                drawer.step(step);
                if (!transferring)
                    press.step(step);
                if (!transferring) {
                    pillWidth.step(step);
                    artistRow.step(step);
                    lift.step(step);
                }
                seek.step(step, speed);
            });
        } else {
            popup.snap();
            this.motion.lyrics.snap();
            drawer.snap();
            press.snap();
            seek.snap();
            pillWidth.snap();
            artistRow.snap();
            lift.snap();
        }
        if (previousWidth !== Math.round(pillWidth.value) || previousRow !== artistRow.value)
            this._layoutPill();
        const swell = lift.value;
        this.pill.translation_y = swell * -8;
        const scale = this.hoverScale * press.value * (1 + swell * 0.075);
        this.pill.set_scale(scale, scale);
        // Playback owns the frame clock independently of the morph springs.
        const hoverSettled = this._holdRestScale || lifting || this.hoverScale === hover;
        let active = playbackVisible || (this.animations && (
            (!transferring && (!press.settled || !lift.settled || !hoverSettled ||
                !pillWidth.settled || !artistRow.settled))));
        const spinCover = this.vinyl || (this._coverIsDisc() && !!this.popupAttached);
        disc.setPlaying(this.animations && this.actor.mapped && spinCover && playing);
        if (this.animations && this.actor.mapped && spinCover) {
            if (this.queuedDiscDirection && !disc.phase) {
                disc.skip(this.queuedDiscDirection, () => {
                    if (!this.queuedDiscDirection)
                        return;
                    this.discArt = this.queuedDisc;
                    this.prevDiscArt = this.discArt;
                    this.queuedDisc = null;
                    this.queuedDiscDirection = 0;
                    this.pillCover.queue_repaint();
                    this.album.queue_repaint();
                });
            }
            if (disc.active) {
                substep(dt, step => disc.step(step, speed));
                this.pillCover.queue_repaint();
                if (this._coverIsDisc())
                    this.album.queue_repaint();
                active ||= disc.active || this.queuedDiscDirection !== 0;
            }
        } else if (disc.phase || this.queuedDiscDirection) {
            disc.reset();
            this.queuedDisc = null;
            this.queuedDiscDirection = 0;
            this.discArt = this.art;
            this.prevDiscArt = this.prevArt;
            this.pillCover.queue_repaint();
        }
        if (this.togglePrediction?.until <= time)
            this._updateButtonState();
        active ||= !!this.togglePrediction;
        const popupRipple = this.ripples.some(ripple => !ripple.side);
        const drawerRipple = this.ripples.some(ripple => ripple.side);
        for (const ripple of this.ripples)
            ripple.age += this.animations ? dt * speed : 1;
        this.ripples = this.ripples.filter(ripple => ripple.age < 1);
        active ||= this.ripples.length > 0;
        if (this.popupAttached && !this.popupOpen && this._popupLanded()) {
            this._detachPopup(true);
            active = true; // Resume any pill springs held during the handoff.
        }
        if (!this.palette.settled) {
            if (this.animations)
                this.palette.step(dt);
            else
                this.palette.snap();
            if (this.palette.settled)
                this.prevArt = this.prevDiscArt = null;
            this._repaintArtwork();
            active = true;
        }
        if (this.popupAttached || playbackVisible)
            active = this._tickProgress(dt, time) || active;
        if (this.popupAttached && this.text.progress < 1) {
            const swapDuration = this.mode === 'fullsize' ? 1 / 2.6 : 1 / 2.35;
            this.text.progress = this.animations
                ? Math.min(1, this.text.progress + dt * speed / swapDuration) : 1;
            if (this.text.progress >= 1) {
                this.text.progress = 1;
                this.text.outgoing = null;
            }
            active = true;
        }
        if (this.popupAttached) {
            this._layoutPopup();
            active ||= !this.motion.lyrics.settled;
            const pointerChanged = this._stepPopupLight(dt);
            if (pointerChanged && this.causticExtent)
                this.controlSurface.queue_repaint();
            if (popupRipple || pointerChanged)
                this._repaintPopupLight();
            if (playing && this.popupOpen && time >= this._nextSync) {
                this._nextSync = time + 5;
                this.player.syncPosition();
            }
            const buttonsActive = this._stepButtons(this.popupButtons, dt);
            active ||= buttonsActive || !popup.settled || !seek.settled || this.text.progress < 1 ||
                this.popupPointer.alpha !== this.popupPointer.target;
            this._queuePopupRedraw();
        }
        if (this.drawerAttached) {
            if (drawer.settled && drawer.target === 0) {
                this._detachDrawer();
            } else {
                const animateSeam = playing && this.animations;
                if (animateSeam)
                    this.seamPhase = (this.seamPhase + dt * TAU / 4.8) % TAU;
                this.seamAlpha = 1 - (1 - (0.5 + 0.5 * Math.sin(this.seamPhase))) * 0.18;
                this._layoutDrawer();
                if (animateSeam || !drawer.settled || drawerRipple)
                    this.drawerLight.queue_repaint();
                const buttonsActive = this._stepButtons(this.drawerButtons, dt);
                active ||= buttonsActive || !drawer.settled || !!this.drawerCloseAt;
            }
        }
        return active;
    }

    destroy() {
        if (this.closed)
            return;
        this.closed = true;
        const actorAlive = !this._actorDestroyed;
        try {
            this.cava.stop();
        } catch (e) {
            // Already stopped while the dock tore the actor down.
        }
        try {
            this.timeline?.stop();
        } catch (e) {
            this.timeline = null;
        }
        this.timeline = null;
        for (const [object, id] of this.signals) {
            try {
                object.disconnect(id);
            } catch (e) {
                // The dock can dispose actors before this teardown runs.
            }
        }
        this.signals.length = 0;
        if (actorAlive) {
            try {
                this._releaseCapture();
                this._detachPopup();
                this._detachDrawer();
                this.popupOpen = false;
                if (this.albumPointer)
                    this._updateAlbumCursor();
                this.popupGroup?.destroy();
                this.drawer?.destroy();
                if (!this._actorDestroyed)
                    this.actor?.destroy();
            } catch (e) {
                this._actorDestroyed = true;
            }
        } else {
            try {
                this._releaseCapture();
            } catch (e) {
                // The stage grab is already gone with the actor.
            }
            try {
                if (this.popupAttached)
                    Main.layoutManager.removeChrome(this.popupGroup);
            } catch (e) {
                // Chrome was dropped with the popup.
            }
            try {
                if (this._drawerChrome)
                    Main.layoutManager.removeChrome(this.drawer);
            } catch (e) {
                // Chrome was dropped with the drawer.
            }
            this.popupAttached = false;
            this.drawerAttached = false;
            this._drawerChrome = false;
        }
        try {
            this.lyricsPane?.destroy();
        } catch (e) {
            // The lyrics actor can already be disposed with the popup.
        }
        try {
            disposeRendererCaches();
        } catch (e) {
            // Renderer caches are best-effort after a dock rebuild.
        }
        try {
            this.artRequest?.cancel();
        } catch (e) {
            this.artRequest = null;
        }
        try {
            this.artwork.destroy();
        } catch (e) {
            // Artwork is released on a best-effort basis.
        }
        try {
            this.mpris.destroy();
        } catch (e) {
            // MPRIS watches are released on a best-effort basis.
        }
        this.motion.disc.reset();
        this.player = this.art = this.discArt = this.scrub = null;
        this.prevArt = this.prevDiscArt = this.queuedDisc = null;
        this.lyricsPane = null;
    }
}