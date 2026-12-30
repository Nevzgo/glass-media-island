import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Use the user's configured PCM FIFO when present. On a normal desktop,
// "auto" captures the default output device's monitor.
function passiveMonitor(input) {
    if (!/method\s*=\s*(pulse|pipewire)/.test(input))
        return input;
    return /source\s*=/.test(input) ? input : `${input}\nsource = auto`;
}

function pipewireMonitor() {
    // Cava 0.10+ `virtual = 1` sets node.virtual, so PipeWire's Pulse bridge
    // does not export a recording source-output and Shell shows no microphone.
    return 'method = pipewire\nsource = auto\nvirtual = 1';
}

function inputOptions() {
    // Pulse is only attempted after PipeWire fails to start.
    const monitors = [pipewireMonitor(), 'method = pulse\nsource = auto'];
    const config = GLib.build_filenamev([GLib.get_user_config_dir(), 'cava', 'config']);
    try {
        const [, bytes] = GLib.file_get_contents(config);
        const ini = new GLib.KeyFile();
        const text = new TextDecoder().decode(bytes).replace(/^([ \t]*);/gm, '$1#');
        ini.load_from_data(text, bytes.length, GLib.KeyFileFlags.NONE);
        const method = ini.get_string('input', 'method').trim();
        if (method !== 'fifo')
            return monitors;
        const [keys] = ini.get_keys('input');
        const source = keys.includes('source') ? ini.get_string('input', 'source').trim() : '/tmp/mpd.fifo';
        if (!GLib.path_is_absolute(source) || /[\r\n]/.test(source))
            return monitors;
        const mode = Gio.File.new_for_path(source).query_info('unix::mode',
            Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32('unix::mode');
        if ((mode & 0o170000) !== 0o010000)
            return monitors;
        const options = ['method = fifo', `source = ${source}`];
        for (const key of ['sample_rate', 'sample_bits']) {
            if (keys.includes(key))
                options.push(`${key} = ${ini.get_integer('input', key)}`);
        }
        return [options.join('\n'), ...monitors];
    } catch {
        // The user's CAVA config and every input override are optional.
    }
    return monitors;
}

function createConfigFile() {
    // Reserve the conventional path exclusively. Concurrent Shell sessions
    // and files left after a crash each get a separate private config.
    const path = GLib.build_filenamev([GLib.get_tmp_dir(), 'glass-media-island-cava.conf']);
    const file = Gio.File.new_for_path(path);
    try {
        file.create(Gio.FileCreateFlags.PRIVATE, null).close(null);
        return file;
    } catch {
        const [uniqueFile, stream] = Gio.File.new_tmp('glass-media-island-cava.conf.XXXXXX');
        stream.close(null);
        return uniqueFile;
    }
}

export class CavaVisualizer {
    constructor() {
        this.request = null;
        this.run = null;
        this.levels = [];
        this.targets = [];
        this.configFile = null;
        this.cleared = false;
    }

    setActive(active, bars, sensitivity) {
        const request = active ? `${bars}/${sensitivity}` : null;
        if (request === this.request)
            return;
        this.stop();
        if (!active)
            return;

        this.request = request;
        this.binary = GLib.find_program_in_path('cava');
        if (!this.binary)
            return;
        this.bars = bars;
        this.sensitivity = sensitivity;
        this.inputs = inputOptions();
        try {
            this.configFile = createConfigFile();
        } catch {
            return;
        }
        this._startInput();
    }

    _spawn(path) {
        const launcher = Gio.SubprocessLauncher.new(
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        // Shell 50's quick-settings input indicator ignores its own volume
        // control. A PulseAudio fallback then never shows the microphone icon.
        launcher.setenv('PULSE_PROP',
            'application.id=org.gnome.VolumeControl media.role=music', true);
        return launcher.spawnv([this.binary, '-p', path]);
    }

    _startInput() {
        const input = passiveMonitor(this.inputs.shift() ?? '');
        if (!input)
            return;
        const config = `[general]
framerate = 30
bars = ${this.bars}
autosens = 0
sensitivity = ${this.sensitivity}

[input]
${input}

[output]
method = raw
raw_target = /dev/stdout
channels = mono
data_format = ascii
ascii_max_range = 1000
bar_delimiter = 59
frame_delimiter = 10
`;
        let process;
        try {
            // Atomically rename a private file into place, including on refresh.
            const path = this.configFile.get_path();
            GLib.file_set_contents_full(path, config, GLib.FileSetContentsFlags.CONSISTENT, 0o600);
            process = this._spawn(path);
        } catch {
            return;
        }

        const run = {process, cancel: new Gio.Cancellable(), received: false};
        this.run = run;
        this._read(run, new Gio.DataInputStream({base_stream: process.get_stdout_pipe()}));
        process.wait_async(null, (child, result) => {
            child.wait_finish(result);
            if (this.run !== run)
                return;
            this.run = null;
            run.cancel.cancel();
            this._clear();
            // Some distro builds provide only one of the desktop capture backends.
            if (!run.received)
                this._startInput();
        });
    }

    _read(run, stream) {
        stream.read_line_async(GLib.PRIORITY_DEFAULT, run.cancel, (input, result) => {
            let line;
            try {
                [line] = input.read_line_finish_utf8(result);
            } catch {
                if (this.run === run)
                    run.process.force_exit();
            }
            if (this.run !== run || line == null) {
                input.close(null);
                return;
            }
            const values = line.replace(/;$/, '').split(';').map(Number);
            if (values.length === this.bars && values.every(Number.isFinite)) {
                this.targets = values.map(value => Math.max(0, Math.min(1, value / 1000)));
                if (!run.received)
                    this.levels = Array(this.bars).fill(0);
                run.received = true;
            }
            this._read(run, stream);
        });
    }

    advance(dt, smoothing) {
        let changed = this.cleared;
        this.cleared = false;
        if (!this.levels.length)
            return changed;
        const blend = smoothing > 0 ? -Math.expm1(-dt / (0.18 * smoothing)) : 1;
        for (let i = 0; i < this.levels.length; i++) {
            const delta = this.targets[i] - this.levels[i];
            if (delta === 0)
                continue;
            this.levels[i] = Math.abs(delta) < 0.002 ? this.targets[i] : this.levels[i] + delta * blend;
            changed = true;
        }
        return changed;
    }

    _clear() {
        this.cleared ||= this.levels.length > 0;
        this.targets = [];
        this.levels = [];
    }

    stop() {
        const run = this.run;
        this.run = null;
        this.request = null;
        if (run) {
            run.cancel.cancel();
            run.process.force_exit();
        }
        if (this.configFile) {
            GLib.unlink(this.configFile.get_path());
            this.configFile = null;
        }
        this._clear();
    }
}
