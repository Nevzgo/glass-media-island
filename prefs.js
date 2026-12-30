import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function hexToRgba(hex) {
    const rgba = new Gdk.RGBA();
    if (!rgba.parse(hex))
        rgba.parse('#4f7de8');
    return rgba;
}

function rgbaToHex(rgba) {
    const channel = value => Math.round(clamp(value, 0, 1) * 255).toString(16).padStart(2, '0');
    return `#${channel(rgba.red)}${channel(rgba.green)}${channel(rgba.blue)}`;
}

export default class GlassMediaIslandPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const externalSignals = [];
        window.set_default_size(640, 760);

        const page = (title, icon) => {
            const widget = new Adw.PreferencesPage({title, icon_name: icon});
            window.add(widget);
            return widget;
        };
        const group = (parent, title) => {
            const widget = new Adw.PreferencesGroup({title});
            parent.add(widget);
            return widget;
        };
        const combo = (parent, key, title, options, subtitle = '') => {
            const row = new Adw.ComboRow({
                title, subtitle, model: Gtk.StringList.new(options.map(([, label]) => label)),
            });
            const sync = () => {
                const index = options.findIndex(([value]) => value === settings.get_string(key));
                if (index >= 0 && row.selected !== index)
                    row.selected = index;
            };
            sync();
            externalSignals.push(settings.connect(`changed::${key}`, sync));
            row.connect('notify::selected', () => {
                const value = options[row.selected]?.[0];
                if (value !== undefined && settings.get_string(key) !== value)
                    settings.set_string(key, value);
            });
            parent.add(row);
            return row;
        };
        const toggle = (parent, key, title, subtitle = '') => {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            parent.add(row);
            return row;
        };
        const adjustment = (key, step) => {
            const [, range] = settings.settings_schema.get_key(key).get_range().recursiveUnpack();
            const [lower, upper] = range;
            return new Gtk.Adjustment({
                lower, upper, step_increment: step, page_increment: step * 10,
            });
        };
        const spin = (parent, key, title, subtitle = '', step = 1, digits = 0) => {
            const value = adjustment(key, step);
            const row = new Adw.SpinRow({title, subtitle, adjustment: value, digits, numeric: true});
            settings.bind(key, value, 'value', Gio.SettingsBindFlags.DEFAULT);
            parent.add(row);
            return row;
        };
        const slider = (parent, key, title, subtitle, step, digits) => {
            const value = adjustment(key, step);
            const row = new Adw.ActionRow({title, subtitle});
            const scale = new Gtk.Scale({
                adjustment: value, digits, hexpand: true, valign: Gtk.Align.CENTER,
                width_request: 180, draw_value: true,
            });
            row.add_suffix(scale);
            row.activatable_widget = scale;
            settings.bind(key, value, 'value', Gio.SettingsBindFlags.DEFAULT);
            parent.add(row);
            return row;
        };
        const color = (parent, key, title) => {
            const row = new Adw.ActionRow({title, subtitle: '#RRGGBB'});
            const dialog = new Gtk.ColorDialog();
            const button = new Gtk.ColorDialogButton({dialog, valign: Gtk.Align.CENTER});
            const sync = () => button.set_rgba(hexToRgba(settings.get_string(key)));
            sync();
            externalSignals.push(settings.connect(`changed::${key}`, sync));
            button.connect('notify::rgba', () => {
                const hex = rgbaToHex(button.get_rgba());
                if (settings.get_string(key).toLowerCase() !== hex)
                    settings.set_string(key, hex);
            });
            const follow = () => {
                row.sensitive = settings.get_boolean('custom-accent-enabled');
            };
            follow();
            externalSignals.push(settings.connect('changed::custom-accent-enabled', follow));
            row.add_suffix(button);
            parent.add(row);
            return row;
        };

        const glass = page('Glass & Shape', 'preferences-desktop-appearance-symbolic');
        const shape = group(glass, 'Shape');
        combo(shape, 'display-mode', 'Mode', [
            ['fullsize', 'Full card'],
            ['compact', 'Compact'],
            ['side_expand', 'Side expand'],
        ]);
        combo(shape, 'material', 'Material', [
            ['liquid_glass', 'Liquid glass'],
            ['acrylic', 'Acrylic'],
            ['mica_like', 'Mica'],
            ['transparent', 'Transparent'],
            ['transparent_borderless', 'Transparent, no border'],
        ]);
        combo(shape, 'appearance', 'Appearance', [
            ['system', 'Match system'],
            ['dark', 'Dark'],
            ['light', 'Light'],
        ]);
        spin(shape, 'expanded-width', 'Card width');
        spin(shape, 'expanded-height', 'Maximum height');
        spin(shape, 'expanded-corner-radius', 'Shell radius');
        spin(shape, 'card-corner-radius', 'Lower card radius', '0 matches the shell');
        spin(shape, 'cover-corner-radius', 'Cover radius', '0 is automatic');
        spin(shape, 'popup-spacing', 'Outer padding');
        spin(shape, 'popup-card-gap', 'Gap above the controls');
        const optics = group(glass, 'Glass');
        slider(optics, 'liquid-blur-radius', 'Liquid glass blur', 'Background sample, in pixels', 0.1, 2);
        slider(optics, 'acrylic-blur-radius', 'Acrylic blur', 'Background sample, in pixels', 0.1, 1);
        slider(optics, 'refraction-strength', 'Refraction', '', 0.01, 2);
        slider(optics, 'chromatic-dispersion', 'Chromatic dispersion', '', 0.01, 2);
        toggle(optics, 'caustic-enabled', 'Caustics under the card', 'Light theme, liquid glass');
        toggle(optics, 'vinyl-mode', 'Vinyl disc', 'Spinning cover on the full and compact cards');

        const colorPage = page('Colors & Lighting', 'preferences-color-symbolic');
        const wash = group(colorPage, 'Album wash');
        slider(wash, 'album-tint', 'Color intensity', '', 0.01, 2);
        combo(wash, 'wash-direction', 'Wash direction', [
            ['bottom-up', 'Bottom to top'],
            ['top-down', 'Top to bottom'],
            ['uniform', 'Uniform'],
        ]);
        slider(wash, 'shell-wash-opacity-dark', 'Shell, dark theme', '', 0.01, 2);
        slider(wash, 'shell-wash-opacity-light', 'Shell, light theme', '', 0.01, 2);
        slider(wash, 'card-wash-opacity-dark', 'Card, dark theme', '', 0.01, 2);
        slider(wash, 'card-wash-opacity-light', 'Card, light theme', '', 0.01, 2);
        toggle(wash, 'custom-accent-enabled', 'Custom accent color');
        color(wash, 'custom-accent-color', 'Accent color');
        const light = group(colorPage, 'Edge & light');
        slider(light, 'rim-brightness', 'Glass rim brightness', '', 0.01, 2);
        slider(light, 'fresnel-opacity', 'Black Fresnel edge', '', 0.01, 2);
        toggle(light, 'pointer-light', 'Pointer light');
        slider(light, 'hover-light-intensity', 'Hover highlight', '', 0.01, 2);
        toggle(light, 'feedback-animation', 'Press ripple');
        slider(light, 'ripple-intensity', 'Ripple strength', '', 0.01, 2);
        slider(light, 'incident-light-intensity', 'Button light', '', 0.01, 2);

        const text = page('Progress & Text', 'preferences-desktop-font-symbolic');
        const progress = group(text, 'Progress');
        combo(progress, 'progress-style', 'Style', [
            ['comet', 'Comet'],
            ['spindle', 'Spindle'],
            ['wave', 'Wave'],
            ['pulse', 'Pulse'],
            ['shimmer', 'Shimmer'],
            ['minimal', 'Solid'],
        ]);
        toggle(progress, 'comet-glow', 'Progress glow', 'Off leaves a solid track');
        slider(progress, 'track-thickness', 'Track thickness', '', 0.1, 1);
        spin(progress, 'comet-tail-length', 'Comet tail length');
        slider(progress, 'comet-glow-intensity', 'Comet brightness', '', 0.01, 2);
        const type = group(text, 'Text & pill');
        spin(type, 'title-font-size', 'Title size');
        spin(type, 'artist-font-size', 'Artist size');
        spin(type, 'pill-height', 'Pill height');
        spin(type, 'pill-width', 'Pill width');
        toggle(type, 'side-show-track-info', 'Text in side mode',
            'Off turns the pill into a vinyl disc');
        toggle(type, 'lyrics-enabled', 'Lyrics when the cover is clicked');
        const cava = group(text, 'Visualizer');
        const cavaEnabled = toggle(cava, 'cava-enabled', 'Show CAVA');
        const cavaRows = [
            combo(cava, 'cava-placement', 'Placement', [
                ['pill', 'Pill'], ['card', 'Card'], ['both', 'Both'],
            ]),
            spin(cava, 'cava-bars', 'Bar count'),
            slider(cava, 'cava-sensitivity', 'Sensitivity', 'Percent', 1, 0),
            slider(cava, 'cava-smoothing', 'Smoothing', '', 0.01, 2),
        ];
        const syncCava = () => {
            const enabled = settings.get_boolean('cava-enabled');
            for (const row of cavaRows)
                row.sensitive = enabled;
        };
        syncCava();
        cavaEnabled.connect('notify::active', syncCava);

        const physics = page('Physics & Panel', 'preferences-system-symbolic');
        const place = group(physics, 'Panel');
        combo(place, 'panel-position', 'Panel slot', [
            ['left', 'Left'],
            ['center', 'Center'],
            ['right', 'Right'],
        ]);
        spin(place, 'panel-top-gap', 'Gap from the panel');
        toggle(place, 'hide-when-inactive', 'Hide when nothing is playing');
        toggle(place, 'show-paused', 'Show while paused');
        toggle(place, 'download-artwork', 'Download artwork over HTTPS');
        const motion = group(physics, 'Motion');
        toggle(motion, 'elastic-animation', 'Elastic open');
        combo(motion, 'close-animation', 'Close', [
            ['elastic', 'Elastic bounce'],
            ['smooth', 'Smooth'],
            ['linear', 'Quick linear'],
        ]);
        toggle(motion, 'post-landing-swell', 'Pill bounce after landing');
        slider(motion, 'animation-speed', 'Animation speed', 'Percent of normal', 1, 0);
        slider(motion, 'spring-stiffness', 'Spring stiffness', '', 1, 0);
        slider(motion, 'spring-damping', 'Damping', '', 0.1, 1);
        spin(motion, 'hover-scale', 'Hover scale', '', 0.01, 2);
        spin(motion, 'hover-lerp-speed', 'Response speed', '', 0.1, 1);
        const resetGroup = group(physics, 'Reset');
        const resetRow = new Adw.ButtonRow({title: 'Reset all settings'});
        resetRow.add_css_class('destructive-action');
        resetRow.connect('activated', () => confirmReset(window, settings));
        resetGroup.add(resetRow);

        window.connect('close-request', () => {
            for (const id of externalSignals)
                settings.disconnect(id);
            externalSignals.length = 0;
            return false;
        });
    }
}

function confirmReset(window, settings) {
    const dialog = new Adw.AlertDialog({
        heading: 'Reset all settings?',
        body: 'Media Island settings will return to their defaults.',
    });
    dialog.add_response('cancel', 'Cancel');
    dialog.add_response('reset', 'Reset');
    dialog.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
    dialog.set_default_response('cancel');
    dialog.set_close_response('cancel');
    dialog.connect('response', (_dialog, response) => {
        if (response !== 'reset')
            return;
        for (const key of settings.settings_schema.list_keys())
            settings.reset(key);
    });
    dialog.present(window);
}