import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import './lyrics.js';
import './cava.js';
import {Island} from './island.js';

export default class GlassMediaIslandExtension extends Extension {
    async enable() {
        try {
            this._settings = this.getSettings();
            this._island = new Island(this._settings);
            this._settingsSignals = [];
            this._enabled = true;
            this._bindPlacement();
            this._place();
            this._island.start();
        } catch (error) {
            this.disable();
            throw error;
        }
    }

    _bindPlacement() {
        this._settingsSignals.push(this._settings.connect('changed::panel-position', () => this._place()));
    }

    _disconnectPlacement() {
        if (this._settings) {
            for (const id of this._settingsSignals ?? [])
                this._settings.disconnect(id);
        }
        this._settingsSignals = [];
    }

    _place() {
        if (!this._enabled || !this._island?.actor || this._island._actorDestroyed)
            return;
        this._placeInPanel();
    }

    _placeInPanel() {
        const boxes = {
            left: Main.panel._leftBox,
            center: Main.panel._centerBox,
            right: Main.panel._rightBox,
        };
        const box = boxes[this._settings.get_string('panel-position')];
        const actor = this._island.actor;
        const parent = actor.get_parent();
        if (box !== parent) {
            parent?.remove_child(actor);
            box.add_child(actor);
        }
    }

    disable() {
        this._enabled = false;
        this._disconnectPlacement();
        this._island?.destroy();
        this._island = null;
        this._settings = null;
    }
}