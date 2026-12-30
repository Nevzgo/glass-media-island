import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

Gio._promisify(Gio.File.prototype, 'query_info_async');
Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');
Gio._promisify(Soup.Session.prototype, 'send_and_read_async', 'send_and_read_finish');

const PRIORITY = GLib.PRIORITY_DEFAULT;
const NO_LYRICS = 'No synced lyrics found';
const decoder = new TextDecoder();

export function parseLrc(lrc) {
    const lines = [];
    const offset = Number(lrc.match(/\[offset:\s*([+-]?\d+)\s*\]/i)?.[1] ?? 0);
    for (const raw of lrc.split(/\r?\n/)) {
        const timestamps = [...raw.matchAll(/\[(\d+):([0-5]\d)(?:[.:](\d{1,3}))?\]/g)];
        if (!timestamps.length)
            continue;
        const last = timestamps[timestamps.length - 1];
        const text = raw.slice(last.index + last[0].length).trim();
        for (const [, minutes, seconds, fraction = ''] of timestamps) {
            const ms = (Number(minutes) * 60 + Number(seconds)) * 1000 +
                Number(fraction.padEnd(3, '0')) - offset;
            const at = Math.max(0, ms);
            lines.push({at, timeSeconds: at / 1000, text});
        }
    }
    return lines.sort((a, b) => a.at - b.at);
}

export function activeLineAt(lines, positionMs) {
    let lo = 0;
    let hi = lines.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (lines[mid].at <= positionMs)
            lo = mid + 1;
        else
            hi = mid;
    }
    return lo - 1;
}

function trackSignature(track) {
    return [track?.title?.trim() ?? '', track?.artist?.trim() ?? '',
        track?.album?.trim() ?? '', Math.round((track?.length || 0) / 1e6)];
}

function lyricText(record) {
    return {
        synced: typeof record?.syncedLyrics === 'string' ? record.syncedLyrics.trim() : '',
        plain: typeof record?.plainLyrics === 'string' ? record.plainLyrics.trim() : '',
    };
}

function matchRecording(records, [title, artist, album, duration]) {
    const norm = value => String(value ?? '').normalize('NFKC').trim().toLowerCase();
    const candidates = records.filter(r => norm(r.trackName) === norm(title) &&
        norm(r.artistName) === norm(artist) && (!duration || Math.abs(r.duration - duration) <= 3));
    const score = r => (album && norm(r.albumName) === norm(album) ? 4 : 0) +
        (r.syncedLyrics ? 2 : 0) + (r.plainLyrics ? 1 : 0);
    return candidates.sort((a, b) => score(b) - score(a))[0];
}

export class LyricsStore {
    constructor() {
        this.session = new Soup.Session({timeout: 12, user_agent: 'Glass Media Island/1 (glass-media-island@nevzgo)'});
        this.directory = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_tmp_dir(), 'glass-media-island-lyrics']));
    }

    async _cacheFile(signature, cancel) {
        if (GLib.mkdir_with_parents(this.directory.get_path(), 0o700) !== 0)
            return null;
        const info = await this.directory.query_info_async('standard::type,unix::mode,owner::user',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, PRIORITY, cancel);
        if (info.get_file_type() !== Gio.FileType.DIRECTORY ||
            info.get_attribute_string('owner::user') !== GLib.get_user_name() ||
            (info.get_attribute_uint32('unix::mode') & 0o077) !== 0)
            return null;
        const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, JSON.stringify(signature), -1);
        return this.directory.get_child(`${hash}.json`);
    }

    async _request(path, params, cancel) {
        const query = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
        const message = Soup.Message.new('GET', `https://lrclib.net/api/${path}?${query}`);
        const bytes = await this.session.send_and_read_async(message, PRIORITY, cancel);
        if (message.status_code === 404)
            return null;
        if (message.status_code !== 200)
            throw new Error(`LRCLIB returned HTTP ${message.status_code}`);
        return JSON.parse(decoder.decode(bytes.get_data()));
    }

    async lookup(signature, cancel) {
        const [title, artist, album, duration] = signature;
        if (!title || !artist)
            return lyricText(null);
        let file;
        try {
            file = await this._cacheFile(signature, cancel);
            if (file) {
                const [contents] = await file.load_contents_async(cancel);
                const cached = JSON.parse(decoder.decode(contents));
                if (typeof cached.synced === 'string' && typeof cached.plain === 'string')
                    return cached;
            }
        } catch (error) {
            if (cancel.is_cancelled())
                throw error;
        }
        const query = {track_name: title, artist_name: artist};
        let record = null;
        if (duration && album)
            record = await this._request('get', {...query, album_name: album, duration}, cancel);
        if (!record) {
            const records = await this._request('search', query, cancel);
            record = matchRecording(Array.isArray(records) ? records : [], signature);
        }
        const result = lyricText(record);
        if (file && (result.synced || result.plain)) {
            try {
                const data = new GLib.Bytes(new TextEncoder().encode(JSON.stringify(result)));
                await file.replace_contents_bytes_async(data, null, false,
                    Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, cancel);
            } catch (error) {
                if (cancel.is_cancelled())
                    throw error;
            }
        }
        return result;
    }
}

export class LyricsPane {
    constructor(onSeek) {
        this.onSeek = onSeek;
        this.store = new LyricsStore();
        this.actor = new St.ScrollView({
            accessible_name: 'Synced lyrics', can_focus: false, overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        this.list = new St.BoxLayout({vertical: true, style: 'spacing: 6px;'});
        this.actor.set_child(this.list);
        this.adjustment = this.actor.get_vadjustment();
        this.actor.connect('notify::allocation', () => this._queueCenter());
        this.adjustment.connectObject('notify::upper', () => this._queueCenter(), this.actor);
        this.lines = [];
        this.labels = [];
        this.active = -1;
        this.positionMs = 0;
        this.dark = true;
    }

    setDark(dark) {
        if (this.dark === dark)
            return;
        this.dark = dark;
        const active = this.labels[this.active];
        for (const label of this.list.get_children()) {
            const synced = this.labels.includes(label);
            label.style = this._lineStyle(!synced || label === active);
        }
    }

    _lineStyle(active) {
        const color = this.dark ? '#ffffff' : '#141418';
        return active
            ? `font-size: 14px; font-weight: bold; color: ${color};`
            : `font-size: 14px; color: ${color};`;
    }

    async showTrack(track) {
        const signature = trackSignature(track);
        const key = JSON.stringify(signature);
        if (this.key === key)
            return;
        this.stop();
        this.key = key;
        this._showText('Loading lyrics…');
        const cancel = new Gio.Cancellable();
        this.cancel = cancel;
        try {
            const {synced, plain} = await this.store.lookup(signature, cancel);
            if (cancel.is_cancelled())
                return;
            const lines = parseLrc(synced);
            if (!lines.some(line => line.text)) {
                this._showText(plain || NO_LYRICS);
                return;
            }
            this._clear();
            this.lines = lines;
            this.labels = lines.map(line => this._addLabel(line.text, 89, line));
            this.updatePosition(this.positionMs * 1000, this.animate);
        } catch {
            if (!cancel.is_cancelled())
                this._showText(NO_LYRICS);
        }
    }

    _clear() {
        this.active = -1;
        this.lines = [];
        this.labels = [];
        this.list.destroy_all_children();
        this.adjustment.remove_transition('value');
        this.adjustment.value = 0;
    }

    _showText(text) {
        this._clear();
        this._addLabel(text, 255);
    }

    _addLabel(text, opacity, line = null) {
        const seekable = Number.isFinite(line?.timeSeconds);
        const label = new St.Label({
            text, opacity, x_expand: true, reactive: seekable, track_hover: seekable,
            can_focus: false, style: this._lineStyle(opacity === 255),
        });
        label.clutter_text.line_wrap = true;
        label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        if (seekable) {
            label.add_style_class_name('glass-media-lyric');
            label.set_accessible_name(text);
            if (label.set_cursor_type)
                label.set_cursor_type(Clutter.CursorType.POINTER);
            label.connect('button-press-event', (_actor, event) => {
                if (event.get_button() !== 1)
                    return Clutter.EVENT_PROPAGATE;
                label._press = event.get_coords();
                return Clutter.EVENT_PROPAGATE;
            });
            label.connect('button-release-event', (_actor, event) => {
                const press = label._press;
                label._press = null;
                if (event.get_button() !== 1 || !press)
                    return Clutter.EVENT_PROPAGATE;
                const [x, y] = event.get_coords();
                if (Math.hypot(x - press[0], y - press[1]) > 6)
                    return Clutter.EVENT_PROPAGATE;
                this._activateLine(line);
                return Clutter.EVENT_STOP;
            });
        }
        this.list.add_child(label);
        return label;
    }

    _activateLine(line) {
        if (!Number.isFinite(line?.timeSeconds) || this.onSeek?.(line.timeSeconds) === false)
            return;
        const usec = line.timeSeconds * 1e6;
        if (activeLineAt(this.lines, line.timeSeconds * 1000) === this.active) {
            this.animate = true;
            this._queueCenter();
            return;
        }
        this.updatePosition(usec, true);
    }

    updatePosition(usec, animate) {
        this.positionMs = usec / 1000;
        this.animate = animate;
        const index = activeLineAt(this.lines, this.positionMs);
        if (index === this.active)
            return;
        const previous = this.labels[this.active];
        const next = this.labels[index];
        this.active = index;
        for (const label of [previous, next]) {
            if (!label)
                continue;
            const current = label === next;
            label.style = this._lineStyle(current);
            label.ease({opacity: current ? 255 : 89, duration: animate ? 160 : 0,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
        this._queueCenter();
    }

    _queueCenter() {
        if (this.centerId || !this.labels?.length)
            return;
        this.centerId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.centerId = 0;
            const adj = this.adjustment;
            const label = this.labels[this.active];
            if (this.actor.mapped && (!label || label.has_allocation())) {
                const center = label ? label.y + (label.height - adj.page_size) / 2 : 0;
                const value = Math.max(0, Math.min(center, adj.upper - adj.page_size));
                adj.ease(value, {duration: this.animate ? 220 : 0, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    stop() {
        this.cancel?.cancel();
        this.cancel = null;
        this.key = null;
        if (this.centerId)
            GLib.Source.remove(this.centerId);
        this.centerId = 0;
    }

    destroy() {
        this.stop();
        this.store.session.abort();
    }
}