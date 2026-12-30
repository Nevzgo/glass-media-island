import Cairo from 'cairo';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import {clamp} from './physics.js';

const BUS = 'org.freedesktop.DBus';
const BUS_PATH = '/org/freedesktop/DBus';
const PREFIX = 'org.mpris.MediaPlayer2.';
const PLAYER = 'org.mpris.MediaPlayer2.Player';
const PLAYER_PATH = '/org/mpris/MediaPlayer2';
const NO_TRACK = '/org/mpris/MediaPlayer2/TrackList/NoTrack';
const TIMEOUT = 2500;
const PRIORITY = GLib.PRIORITY_DEFAULT;
const MAX_ART_BYTES = 10 * 1024 * 1024;
const MAX_ART_SIZE = 512;
const CACHE_SIZE = 24;
const CACHE_ROOT = GLib.build_filenamev([GLib.get_tmp_dir(), 'glass-media-island-art']);

Gio._promisify(Gio, 'bus_get', 'bus_get_finish');
Gio._promisify(Gio.DBusConnection.prototype, 'call');
Gio._promisify(Gio.DBusProxy, 'new', 'new_finish');
Gio._promisify(Gio.DBusProxy.prototype, 'call');
Gio._promisify(Gio.File.prototype, 'query_info_async');
Gio._promisify(Gio.File.prototype, 'read_async');
Gio._promisify(Gio.File.prototype, 'create_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.InputStream.prototype, 'close_async');
Gio._promisify(Gio.OutputStream.prototype, 'close_async');
Gio._promisify(GdkPixbuf.Pixbuf, 'new_from_stream_at_scale_async', 'new_from_stream_finish');
Gio._promisify(Soup.Session.prototype, 'send_async', 'send_finish');

function read(proxy, property) {
    return proxy.get_cached_property(property)?.recursiveUnpack();
}

function string(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function usec(value) {
    return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function metadataFrom(updates) {
    const metadata = updates?.Metadata;
    if (!metadata || typeof metadata !== 'object')
        return null;
    const unpacked = typeof metadata.recursiveUnpack === 'function'
        ? metadata.recursiveUnpack() : metadata;
    if (!unpacked || typeof unpacked !== 'object')
        return null;
    const title = unpacked['xesam:title'];
    const artUrl = unpacked['mpris:artUrl'];
    const trackId = unpacked['mpris:trackid'];
    if (typeof title !== 'string' && typeof artUrl !== 'string' && typeof trackId !== 'string')
        return null;
    return unpacked;
}

function unpackTrack(metadata) {
    const id = string(metadata['mpris:trackid']);
    const title = string(metadata['xesam:title']);
    const artists = metadata['xesam:artist'];
    const artist = Array.isArray(artists) ? artists.map(string).filter(Boolean).join(', ') : string(artists);
    return {
        id: id && id !== NO_TRACK && GLib.Variant.is_object_path(id) ? id : '',
        title, artist, album: string(metadata['xesam:album']),
        artUrl: string(metadata['mpris:artUrl']),
        length: usec(metadata['mpris:length']),
    };
}

class PlayerSession {
    constructor(proxy, cancellable, dataChanged, changed) {
        this.proxy = proxy;
        this.cancellable = cancellable;
        this.name = proxy.get_name();
        this.dataChanged = dataChanged;
        this.changed = changed;
        this.activity = 0;
        this.positionUsec = usec(read(proxy, 'Position'));
        this.positionTime = GLib.get_monotonic_time();
        this.revision = 0;
        this.seekSerial = 0;
        this.metadataSerial = 0;
        this._refresh([]);
        this.signals = [
            proxy.connect('g-properties-changed', (_proxy, changedProps, invalidated) => {
                let updates = {};
                try {
                    updates = changedProps.recursiveUnpack();
                } catch {
                    updates = {};
                }
                this._refresh([...Object.keys(updates), ...invalidated], updates);
            }),
            proxy.connect('g-signal', (_proxy, _sender, signal, params) => {
                if (signal === 'Seeked') {
                    const [position] = params.deepUnpack();
                    if (Number.isFinite(position)) {
                        this._anchor(usec(position));
                        this.changed(this, false);
                    }
                }
            }),
        ];
        this.syncPosition();
    }

    get playing() {
        return this.status === 'Playing';
    }

    get canToggle() {
        return this.playing ? this.canPause : this.canPlay;
    }

    position(now = GLib.get_monotonic_time()) {
        const elapsed = this.playing ? (now - this.positionTime) * this.rate : 0;
        return clamp(this.positionUsec + elapsed, 0, this.track.length || Infinity);
    }

    _anchor(value, time = GLib.get_monotonic_time()) {
        this.positionUsec = value;
        this.positionTime = time;
        this.revision++;
    }

    _refresh(properties, updates = {}) {
        const time = GLib.get_monotonic_time();
        const oldTrack = this.track;
        const oldStatus = this.status;
        const oldRate = this.rate;
        const position = oldTrack ? this.position(time) : this.positionUsec;
        this.track = unpackTrack(metadataFrom(updates) ?? read(this.proxy, 'Metadata') ?? {});
        this.status = read(this.proxy, 'PlaybackStatus') ?? 'Stopped';
        const rate = read(this.proxy, 'Rate');
        this.rate = Number.isFinite(rate) && rate !== 0 ? rate : 1;
        const controllable = read(this.proxy, 'CanControl') === true;
        this.canNext = controllable && read(this.proxy, 'CanGoNext') === true;
        this.canPrevious = controllable && read(this.proxy, 'CanGoPrevious') === true;
        this.canSeek = controllable && read(this.proxy, 'CanSeek') === true && this.track.length > 0;
        this.canPlay = controllable && read(this.proxy, 'CanPlay') === true;
        this.canPause = controllable && read(this.proxy, 'CanPause') === true;
        const trackChanged = !oldTrack || this.track.id !== oldTrack.id ||
            ((!this.track.id || !oldTrack.id) &&
                (this.track.title !== oldTrack.title || this.track.artist !== oldTrack.artist));
        const artChanged = !!oldTrack && this.track.artUrl !== oldTrack.artUrl;
        if (!oldTrack)
            return;
        if (trackChanged)
            this._reloadMetadata();
        const statusChanged = this.status !== oldStatus;
        const reportedPosition = properties.includes('Position') ? read(this.proxy, 'Position') : undefined;
        if (Number.isFinite(reportedPosition)) {
            this._anchor(usec(reportedPosition), time);
        } else if (trackChanged || statusChanged || this.rate !== oldRate) {
            this._anchor(trackChanged || this.status === 'Stopped' ? 0 : position, time);
            this.syncPosition();
        }
        this.dataChanged(this, trackChanged || statusChanged || artChanged);
    }

    async _reloadMetadata() {
        const serial = ++this.metadataSerial;
        try {
            const reply = await this._call('org.freedesktop.DBus.Properties.Get',
                new GLib.Variant('(ss)', [PLAYER, 'Metadata']));
            if (this.cancellable.is_cancelled() || serial !== this.metadataSerial)
                return;
            const [metadata] = reply.recursiveUnpack();
            const track = unpackTrack(metadata ?? {});
            if (track.artUrl === this.track.artUrl && track.title === this.track.title &&
                track.artist === this.track.artist && track.id === this.track.id)
                return;
            this.track = track;
            this.dataChanged(this, true);
        } catch {
            // The properties-changed snapshot still drives the visible track.
        }
    }

    async syncPosition() {
        if (this._syncing) {
            this._syncAgain = true;
            return;
        }
        this._syncing = true;
        const revision = this.revision;
        try {
            const reply = await this._call('org.freedesktop.DBus.Properties.Get',
                new GLib.Variant('(ss)', [PLAYER, 'Position']));
            const [position] = reply.recursiveUnpack();
            if (!this.cancellable.is_cancelled() && revision === this.revision && Number.isFinite(position)) {
                this._anchor(usec(position));
                this.changed(this, false);
            }
        } catch {
            // Some players only expose Seeked. Keep the extrapolated position.
        } finally {
            this._syncing = false;
            if (this._syncAgain && !this.cancellable.is_cancelled()) {
                this._syncAgain = false;
                this.syncPosition();
            }
        }
    }

    _call(method, args = null) {
        return this.proxy.call(method, args, Gio.DBusCallFlags.NO_AUTO_START,
            TIMEOUT, this.cancellable);
    }

    async transport(method) {
        const allowed = {
            Next: this.canNext, Previous: this.canPrevious, PlayPause: this.canToggle,
        };
        if (!allowed[method])
            return false;
        try {
            await this._call(method);
            return true;
        } catch {
            return false;
        }
    }

    seekTo(seconds) {
        if (!this.canSeek || !Number.isFinite(seconds))
            return false;
        this.seek(seconds * 1e6);
        return true;
    }

    async seek(position, track = this.track) {
        if (!this.canSeek || track !== this.track &&
            (track.id !== this.track.id || track.title !== this.track.title || track.artist !== this.track.artist))
            return;
        const serial = ++this.seekSerial;
        const previous = this.position();
        const target = Math.round(clamp(position, 0, this.track.length));
        const offset = new GLib.Variant('(x)', [Math.round(target - previous)]);
        this._anchor(target);
        const revision = this.revision;
        try {
            const pending = this._call(track.id ? 'SetPosition' : 'Seek',
                track.id ? new GLib.Variant('(ox)', [track.id, target]) : offset);
            this.changed(this, false);
            await pending;
        } catch {
            if (this.cancellable.is_cancelled() || serial !== this.seekSerial ||
                revision !== this.revision)
                return;
            try {
                if (!track.id)
                    throw new Error('Relative seek was rejected');
                await this._call('Seek', offset);
            } catch {
                if (!this.cancellable.is_cancelled() && serial === this.seekSerial &&
                    revision === this.revision) {
                    this._anchor(previous);
                    this.changed(this, false);
                }
            }
        }
    }

    destroy() {
        this.cancellable.cancel();
        for (const id of this.signals)
            this.proxy.disconnect(id);
        this.signals.length = 0;
        this.proxy = null;
    }
}

export class MprisManager {
    constructor(settings, onChange) {
        this.settings = settings;
        this.onChange = onChange;
        this.cancellable = new Gio.Cancellable();
        this.players = new Map();
        this._ownerChanges = new Set();
        this.active = null;
        this.clock = 0;
        this.subscription = 0;
    }

    async start() {
        try {
            const bus = await Gio.bus_get(Gio.BusType.SESSION, this.cancellable);
            if (this.cancellable.is_cancelled())
                return;
            this.bus = bus;
            // Subscribe before enumerating so disappearing and newly opened players
            // cannot leave a ghost session in the snapshot.
            this.subscription = bus.signal_subscribe(BUS, BUS, 'NameOwnerChanged',
                BUS_PATH, null, Gio.DBusSignalFlags.NONE, (_bus, _sender, _path, _iface, _signal, params) => {
                    const [name, , owner] = params.deepUnpack();
                    if (!name.startsWith(PREFIX))
                        return;
                    this._ownerChanges?.add(name);
                    this._remove(name);
                    if (owner)
                        this._add(name, owner);
                    this.refresh();
                });
            const [names] = (await bus.call(BUS, BUS_PATH, BUS, 'ListNames', null,
                new GLib.VariantType('(as)'), Gio.DBusCallFlags.NONE, TIMEOUT,
                this.cancellable)).deepUnpack();
            if (!this.cancellable.is_cancelled()) {
                for (const name of names) {
                    if (name.startsWith(PREFIX) && !this._ownerChanges.has(name))
                        this._add(name);
                }
            }
        } catch (error) {
            if (!this.cancellable.is_cancelled())
                console.warn(`Glass Media Island: could not enumerate media players: ${error.message}`);
        } finally {
            this._ownerChanges = null;
        }
    }

    async _add(name, owner = null) {
        if (this.players.has(name))
            return;
        const entry = {cancellable: new Gio.Cancellable()};
        const flags = Gio.DBusProxyFlags.DO_NOT_AUTO_START |
            Gio.DBusProxyFlags.GET_INVALIDATED_PROPERTIES;
        this.players.set(name, entry);
        try {
            const proxy = await Gio.DBusProxy.new(this.bus, flags, null, name,
                PLAYER_PATH, PLAYER, entry.cancellable);
            if (entry.cancellable.is_cancelled())
                return;
            const currentOwner = proxy.get_name_owner();
            if (!currentOwner || (owner && owner !== currentOwner)) {
                this._remove(name);
                return;
            }
            const changed = (player, activity) => {
                if (activity)
                    player.activity = ++this.clock;
                this.refresh(player);
            };
            entry.player = new PlayerSession(proxy, entry.cancellable, changed,
                player => this.refresh(player));
            this.refresh(entry.player);
        } catch {
            if (!entry.cancellable.is_cancelled())
                this._remove(name);
        }
    }

    _remove(name) {
        const entry = this.players.get(name);
        if (!entry)
            return;
        this.players.delete(name);
        entry.cancellable.cancel();
        entry.player?.destroy();
    }

    seekTo(seconds) {
        return this.active?.seekTo(seconds) === true;
    }

    refresh(changed = null) {
        const paused = this.settings.get_boolean('show-paused');
        let candidate = null;
        for (const {player} of this.players.values()) {
            if (!player || (!player.playing && !(paused && player.status === 'Paused')))
                continue;
            if (!candidate || (player.playing && !candidate.playing) ||
                (player.playing === candidate.playing &&
                    (player.activity > candidate.activity ||
                        (player.activity === candidate.activity && player === this.active))))
                candidate = player;
        }
        if (candidate !== this.active || (candidate && changed === candidate)) {
            this.active = candidate;
            this.onChange?.(candidate);
        }
    }

    destroy() {
        this.onChange = null;
        this.cancellable.cancel();
        if (this.subscription)
            this.bus.signal_unsubscribe(this.subscription);
        this.subscription = 0;
        for (const name of this.players.keys())
            this._remove(name);
        this.active = null;
        this.bus = null;
    }
}

async function boundedBytes(stream, cancellable) {
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const bytes = await stream.read_bytes_async(64 * 1024, PRIORITY, cancellable);
            const length = bytes.get_size();
            if (length === 0)
                break;
            total += length;
            if (total > MAX_ART_BYTES)
                throw new Error('Artwork exceeds the download limit');
            chunks.push(bytes.get_data());
        }
    } finally {
        await stream.close_async(PRIORITY, null).catch(() => {});
    }
    const data = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.length;
    }
    return new GLib.Bytes(data);
}

function createWashSurface(pixbuf) {
    const size = 20;
    const scaled = pixbuf.scale_simple(size, size, GdkPixbuf.InterpType.BILINEAR);
    const pixels = scaled.get_pixels();
    const stride = scaled.get_rowstride();
    const channels = scaled.get_n_channels();
    let rgba = new Float32Array(size * size * 4);
    // Blur premultiplied colors so transparent artwork pixels cannot bleed color.
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const src = y * stride + x * channels;
            const dst = (y * size + x) * 4;
            const alpha = channels === 4 ? pixels[src + 3] / 255 : 1;
            for (let c = 0; c < 3; c++)
                rgba[dst + c] = pixels[src + c] / 255 * alpha;
            rgba[dst + 3] = alpha;
        }
    }
    for (let pass = 0; pass < 3; pass++) {
        const blurred = new Float32Array(rgba.length);
        for (let y = 0; y < size; y++) {
            const top = Math.max(0, y - 1);
            const bottom = Math.min(size - 1, y + 1);
            for (let x = 0; x < size; x++) {
                const left = Math.max(0, x - 1);
                const right = Math.min(size - 1, x + 1);
                const count = (right - left + 1) * (bottom - top + 1);
                const dst = (y * size + x) * 4;
                for (let sy = top; sy <= bottom; sy++) {
                    for (let sx = left; sx <= right; sx++) {
                        const src = (sy * size + sx) * 4;
                        for (let c = 0; c < 4; c++)
                            blurred[dst + c] += rgba[src + c];
                    }
                }
                for (let c = 0; c < 4; c++)
                    blurred[dst + c] /= count;
            }
        }
        rgba = blurred;
    }
    const washSurface = new Cairo.ImageSurface(Cairo.Format.ARGB32, size, size);
    const cr = new Cairo.Context(washSurface);
    try {
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const i = (y * size + x) * 4;
                const alpha = rgba[i + 3];
                if (alpha === 0)
                    continue;
                cr.setSourceRGBA(rgba[i] / alpha, rgba[i + 1] / alpha, rgba[i + 2] / alpha, alpha);
                cr.rectangle(x, y, 1, 1);
                cr.fill();
            }
        }
    } finally {
        cr.$dispose();
    }
    return washSurface;
}

function extractPalette(pixbuf) {
    const samples = pixbuf.scale_simple(8, 8, GdkPixbuf.InterpType.BILINEAR);
    const rgb = samples.get_pixels();
    const rowstride = samples.get_rowstride();
    const channels = samples.get_n_channels();
    const bins = new Map();
    let dominant = [0.30, 0.35, 0.44];
    let accent = dominant;
    let accentScore = 0;
    let maxWeight = 0;
    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
            const i = y * rowstride + x * channels;
            const alpha = channels === 4 ? rgb[i + 3] / 255 : 1;
            if (alpha < 0.35)
                continue;
            const color = [rgb[i] / 255, rgb[i + 1] / 255, rgb[i + 2] / 255];
            const key = color.map(channel => Math.min(7, Math.floor(channel * 8))).join(',');
            const bin = bins.get(key) ?? {weight: 0, sum: [0, 0, 0]};
            bin.weight += alpha;
            for (let channel = 0; channel < 3; channel++)
                bin.sum[channel] += color[channel] * alpha;
            bins.set(key, bin);
            if (bin.weight > maxWeight) {
                maxWeight = bin.weight;
                dominant = bin.sum.map(channel => channel / bin.weight);
            }
            const score = (Math.max(...color) - Math.min(...color)) * Math.max(...color) * alpha;
            if (score > accentScore) {
                accent = color;
                accentScore = score;
            }
        }
    }
    const wash = [];
    const blurred = pixbuf.scale_simple(3, 3, GdkPixbuf.InterpType.BILINEAR);
    const pixels = blurred.get_pixels();
    for (let y = 0; y < 3; y++) {
        for (let x = 0; x < 3; x++) {
            const i = y * blurred.get_rowstride() + x * channels;
            const alpha = channels === 4 ? pixels[i + 3] / 255 : 1;
            wash.push(dominant.map((channel, index) =>
                channel + (pixels[i + index] / 255 - channel) * alpha));
        }
    }
    return {dominant, accent: accentScore > 0.04 ? accent : dominant, wash,
        washSurface: createWashSurface(pixbuf)};
}

export class ArtworkCache {
    constructor() {
        this.entries = new Map();
        this.tasks = new Set();
        this.closed = false;
    }

    async _download(url, cancellable) {
        this.http ??= new Soup.Session({timeout: 10, user_agent: 'Glass Media Island'});
        for (let count = 0; count <= 4 && url?.startsWith('https://'); count++) {
            const message = Soup.Message.new('GET', url);
            if (!message)
                break;
            message.add_flags(Soup.MessageFlags.NO_REDIRECT);
            const stream = await this.http.send_async(message, PRIORITY, cancellable);
            const status = message.get_status();
            const headers = message.get_response_headers();
            if (status >= 200 && status < 300 && headers.get_content_length() <= MAX_ART_BYTES)
                return boundedBytes(stream, cancellable);
            await stream.close_async(PRIORITY, null).catch(() => {});
            const location = headers.get_one('Location');
            if (status < 300 || status >= 400 || !location)
                break;
            url = GLib.Uri.resolve_relative(url, location, GLib.UriFlags.NONE);
        }
        throw new Error('Artwork HTTP request failed');
    }

    async _bytes(uri, allowRemote, cancellable) {
        if (uri.startsWith('https://') && allowRemote)
            return this._download(uri, cancellable);
        if (uri.startsWith('file://')) {
            const parsed = GLib.Uri.parse(uri, GLib.UriFlags.NONE);
            const host = parsed.get_host();
            if (host && host.toLowerCase() !== 'localhost')
                throw new Error('Artwork file must be local');
            const file = Gio.File.new_for_uri(uri);
            const info = await file.query_info_async('standard::type,standard::size',
                Gio.FileQueryInfoFlags.NONE, PRIORITY, cancellable);
            if (!file.is_native() || info.get_file_type() !== Gio.FileType.REGULAR ||
                info.get_size() > MAX_ART_BYTES)
                throw new Error('Invalid artwork file');
            return boundedBytes(await file.read_async(PRIORITY, cancellable), cancellable);
        }
        if (uri.length <= MAX_ART_BYTES * 4 / 3 + 128 &&
            /^data:image\/[\w.+-]+;base64,/i.test(uri)) {
            const data = GLib.base64_decode(uri.slice(uri.indexOf(',') + 1));
            if (data.length > 0 && data.length <= MAX_ART_BYTES)
                return new GLib.Bytes(data);
        }
        throw new Error('Unsupported artwork URI');
    }

    async _ensureDirectory(cancellable) {
        if (!this.directory) {
            GLib.mkdir_with_parents(CACHE_ROOT, 0o700);
            const root = Gio.File.new_for_path(CACHE_ROOT);
            const info = await root.query_info_async('standard::type,owner::user,unix::mode',
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, PRIORITY, cancellable);
            if (info.get_file_type() !== Gio.FileType.DIRECTORY ||
                info.get_attribute_string('owner::user') !== GLib.get_user_name() ||
                (info.get_attribute_uint32('unix::mode') & 0o077) !== 0)
                throw new Error('Artwork cache directory must be private');
            if (this.closed || cancellable.is_cancelled())
                throw new Error('Artwork request cancelled');
            if (!this.directory) {
                const path = GLib.build_filenamev([CACHE_ROOT, GLib.uuid_string_random()]);
                if (GLib.mkdir_with_parents(path, 0o700) !== 0)
                    throw new Error('Could not create artwork cache directory');
                this.directory = path;
            }
        }
        return this.directory;
    }

    async _load(uri, allowRemote, cancellable) {
        const bytes = await this._bytes(uri, allowRemote, cancellable);
        const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
        const pixbuf = await GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
            stream, MAX_ART_SIZE, MAX_ART_SIZE, true, cancellable);
        const directory = await this._ensureDirectory(cancellable);
        const file = Gio.File.new_for_path(GLib.build_filenamev([directory, `${GLib.uuid_string_random()}.png`]));
        let keep = false;
        try {
            const output = await file.create_async(Gio.FileCreateFlags.PRIVATE, PRIORITY, cancellable);
            try {
                await new Promise((resolve, reject) => {
                    pixbuf.save_to_streamv_async(output, 'png', ['compression'], ['1'],
                        cancellable, (_pixbuf, result) => {
                            try {
                                resolve(GdkPixbuf.Pixbuf.save_to_stream_finish(result));
                            } catch (error) {
                                reject(error);
                            }
                        });
                });
            } finally {
                await output.close_async(PRIORITY, null);
            }
            if (this.closed || cancellable.is_cancelled())
                return null;
            // Cairo's GJS binding reads PNG surfaces. Only load our bounded, normalized PNG here.
            const result = {surface: Cairo.ImageSurface.createFromPNG(file.get_path()),
                ...extractPalette(pixbuf)};
            const old = this.entries.get(uri);
            if (old)
                GLib.unlink(old.path);
            this.entries.delete(uri);
            this.entries.set(uri, {path: file.get_path(), result});
            keep = true;
            if (this.entries.size > CACHE_SIZE) {
                const [key, entry] = this.entries.entries().next().value;
                GLib.unlink(entry.path);
                this.entries.delete(key);
            }
            return result;
        } finally {
            if (!keep)
                GLib.unlink(file.get_path());
        }
    }

    peek(uri) {
        const cached = this.entries.get(uri);
        if (!cached)
            return null;
        this.entries.delete(uri);
        this.entries.set(uri, cached);
        return cached.result;
    }

    invalidate(uri) {
        const entry = this.entries.get(uri);
        if (!entry)
            return;
        this.entries.delete(uri);
        GLib.unlink(entry.path);
    }

    async load(uri, allowRemote, cancellable) {
        if (!uri || this.closed || (uri.startsWith('https://') && !allowRemote))
            return null;
        const cached = this.entries.get(uri);
        if (cached) {
            this.entries.delete(uri);
            this.entries.set(uri, cached);
            return cached.result;
        }
        this.tasks.add(cancellable);
        try {
            return await this._load(uri, allowRemote, cancellable);
        } catch {
            return null;
        } finally {
            this.tasks.delete(cancellable);
            this._removeDirectoryIfClosed();
        }
    }

    _removeDirectoryIfClosed() {
        if (this.closed && this.tasks.size === 0 && this.directory) {
            GLib.rmdir(this.directory);
            this.directory = null;
        }
    }

    destroy() {
        this.closed = true;
        for (const task of this.tasks)
            task.cancel();
        this.http?.abort();
        this.http = null;
        for (const entry of this.entries.values())
            GLib.unlink(entry.path);
        this.entries.clear();
        this._removeDirectoryIfClosed();
    }
}