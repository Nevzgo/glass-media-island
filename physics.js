// Durations are in seconds. Position springs and ambient effects share a
// monotonic clock, so the animation remains consistent on slower displays.
export const SUBSTEP = 1 / 120;
export const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
export const mix = (from, to, amount) => from + (to - from) * amount;
export const CLOSE_SPEED_MULTIPLIER = 1.0;

export function compactWidth(compactHeight, preferred = null) {
    const fitted = clamp(220.0 * (compactHeight / 40.0), 150, 280);
    return preferred == null ? fitted : clamp(preferred, 140, 300);
}

export function mixColor(from, to, amount) {
    return from.map((channel, index) => mix(channel, to[index], amount));
}

export function smoothstep(value) {
    const t = clamp(value, 0, 1);
    return t * t * (3 - 2 * t);
}

export function smootherstep(value) {
    const t = clamp(value, 0, 1);
    return t * t * t * (t * (t * 6 - 15) + 10);
}

export function cosineEase(value) {
    const t = clamp(value, 0, 1);
    return 0.5 - 0.5 * Math.cos(Math.PI * t);
}

export function substep(elapsed, update) {
    const dt = clamp(elapsed, 0, 0.10);
    const steps = Math.ceil(dt / SUBSTEP);
    for (let index = 0; index < steps; index++)
        update(dt / steps);
}

export class Spring1D {
    constructor(value, stiffness = 520, damping = 24.2, min = -Infinity, max = Infinity) {
        this.target = this.value = value;
        this.velocity = 0;
        this.stiffness = stiffness;
        this.damping = damping;
        this.min = min;
        this.max = max;
    }

    snap(value = this.target) {
        this.target = this.value = value;
        this.velocity = 0;
    }

    get settled() {
        return Math.abs(this.velocity) < 0.02 && Math.abs(this.target - this.value) < 0.001;
    }

    setCriticalFrequency(omega) {
        this.stiffness = omega * omega;
        this.damping = 2 * omega;
    }

    step(dt) {
        if (this.settled) {
            this.snap();
            return;
        }
        const omega = Math.sqrt(this.stiffness);
        const zeta = this.damping / (2 * omega);
        const error = this.value - this.target;
        let position;
        if (zeta < 0.999) {
            [position, this.velocity] = underdamped(error, this.velocity, omega, zeta, dt);
        } else if (zeta > 1.001) {
            const root = omega * Math.sqrt(zeta * zeta - 1);
            const slow = -this.damping / 2 + root;
            const fast = -this.damping / 2 - root;
            const weight = (this.velocity - fast * error) / (slow - fast);
            const a = weight * Math.exp(slow * dt);
            const b = (error - weight) * Math.exp(fast * dt);
            position = a + b;
            this.velocity = slow * a + fast * b;
        } else {
            [position, this.velocity] = critical(error, this.velocity, omega, dt);
        }
        this.value = clamp(this.target + position, this.min, this.max);
    }
}

export function popupProgress(progress) {
    if (progress > 1)
        return 1 + (progress - 1) * 0.38;
    // Keep the undershoot on the same curve so a close doesn't flatten onto
    // the pill coordinates while the spring is still moving.
    if (progress < 0)
        return Math.max(-0.08, progress) * 0.38;
    return smoothstep(progress) * 0.58 + progress * 0.42;
}

const CRUISE = 36;
const WINDUP = 0.20;
const WHIP = 0.18;
const SETTLE = 0.55;
const PEAK = 720;
const TAU = Math.PI * 2;

// Exact solutions for the error and velocity of damped springs about a fixed target.
function underdamped(error, velocity, omega, zeta, dt) {
    const decay = zeta * omega;
    const frequency = omega * Math.sqrt(1 - zeta * zeta);
    const b = (velocity + decay * error) / frequency;
    const sin = Math.sin(frequency * dt);
    const cos = Math.cos(frequency * dt);
    const envelope = Math.exp(-decay * dt);
    return [
        (error * cos + b * sin) * envelope,
        (velocity * cos - (decay * b + frequency * error) * sin) * envelope,
    ];
}

function critical(error, velocity, omega, dt) {
    const b = velocity + omega * error;
    const envelope = Math.exp(-omega * dt);
    return [(error + b * dt) * envelope, (velocity - omega * b * dt) * envelope];
}

export class DiscMotion {
    constructor() {
        this.angle = 0;
        this.velocity = 0;
        this.playing = false;
        this.phase = null;
        this.age = 0;
        this.coastAge = 0;
        this.coastVelocity = 0;
    }

    setPlaying(playing) {
        if (this.playing === playing)
            return;
        this.playing = playing;
        this.coastAge = 0;
        this.coastVelocity = this.velocity;
    }

    skip(direction, onPeak) {
        if (this.phase)
            return false;
        this.phase = 'windup';
        this.age = 0;
        this.direction = Math.sign(direction) || 1;
        this.origin = this.angle;
        this.windupVelocity = this.velocity;
        this.onPeak = onPeak;
        return true;
    }

    reset() {
        this.phase = null;
        this.onPeak = null;
        this.coastAge = 0;
        this.coastVelocity = this.velocity = 0;
        this.settleAcceleration = 0;
    }

    get active() {
        return this.playing || this.phase !== null || Math.abs(this.velocity) > 0.01;
    }

    step(dt, speed) {
        const elapsed = dt * speed;
        this.age += elapsed;
        if (this.phase === 'windup') {
            const target = -14 * this.direction;
            const t = Math.min(this.age / WINDUP, 1);
            const initialVelocity = this.windupVelocity / speed;
            const [error, velocity] = underdamped(-target, initialVelocity, 40, 0.72, t * WINDUP);
            const [endResidual] = underdamped(-target, initialVelocity, 40, 0.72, WINDUP);
            // Remove the terminal position error without changing the initial velocity.
            this.angle = this.origin + target + error - endResidual * t ** 3;
            this.velocity = (velocity - 3 * endResidual * t ** 2 / WINDUP) * speed;
            if (this.age >= WINDUP) {
                this.phase = 'whip';
                this.origin = this.angle;
                this.windupVelocity = this.velocity / speed;
                this.age -= WINDUP;
            }
        }
        if (this.phase === 'whip') {
            const t = clamp(this.age / WHIP, 0, 1);
            const peak = this.direction * PEAK;
            // Integral of smoothstep gives continuous angle and acceleration.
            this.angle = this.origin + WHIP * (this.windupVelocity * t +
                (peak - this.windupVelocity) * (t ** 3 - 0.5 * t ** 4));
            this.velocity = mix(this.windupVelocity, peak, smoothstep(t)) * speed;
            if (t === 1) {
                this.phase = 'settle';
                this.age -= WHIP;
                this.onPeak?.();
                this.onPeak = null;
            }
        } else if (this.phase === 'settle') {
            const target = (this.playing ? CRUISE : 0) * speed;
            const [error, acceleration] = critical(this.velocity - target,
                this.settleAcceleration ?? 0, 14.55 * speed, dt);
            const previous = this.velocity;
            this.velocity = target + error;
            this.settleAcceleration = acceleration;
            this.angle += (previous + this.velocity) / 2 * dt;
            if (this.age >= SETTLE) {
                this.phase = null;
                this.settleAcceleration = 0;
                this.velocity = target;
                this.coastVelocity = target;
                this.coastAge = 0;
            }
        } else if (!this.phase) {
            const previous = this.velocity;
            this.coastAge += elapsed;
            if (this.playing)
                this.velocity = mix(this.coastVelocity, CRUISE * speed, smoothstep(this.coastAge / 0.08));
            else
                this.velocity = this.coastVelocity * (1 - smoothstep(this.coastAge / 0.85));
            this.angle = (this.angle + (this.velocity + previous) / 2 * dt) % 360;
        }
    }
}

export class CometTrailMotion {
    constructor() {
        this.position = 0;
        this.velocity = 0;
        this.aperture = 1;
        this.visibility = 0;
        this.phase = 0;
        this.breathTime = 0;
    }

    snap(position) {
        this.position = position;
        this.velocity = 0;
        this.aperture = 1;
        this.visibility = 0;
    }

    get wakeOpacity() {
        return smootherstep(this.visibility / 0.55);
    }

    advance(target, elapsed, _width, dragging, animate, speed = 1, rotate = animate) {
        const {position, aperture, phase, visibility} = this;
        const dt = clamp(elapsed, 0, 0.05);
        const wakeActive = animate && !dragging;
        const rate = dt * speed / 0.52;
        this.visibility = clamp(this.visibility + (wakeActive ? rate : -rate), 0, 1);

        this._step(clamp(target, 0, 1), dt);
        if (rotate) {
            const seconds = Math.max(0, elapsed);
            this.phase = (this.phase + seconds * TAU / 4.8) % TAU;
            this.breathTime = (this.breathTime + seconds) % 3.6;
        }

        return position !== this.position || visibility !== this.visibility ||
            this.visibility > 0 || (rotate &&
            (aperture !== this.aperture || phase !== this.phase));
    }

    _step(target, dt) {
        const previous = this.position;
        const [remaining, velocity] = critical(previous - target, this.velocity, 42, dt);
        this.position = clamp(target + remaining, Math.min(previous, target), Math.max(previous, target));
        this.velocity = velocity;
        if (Math.abs(this.position - target) < 1e-5 && Math.abs(this.velocity) < 5e-4) {
            this.position = target;
            this.velocity = 0;
        }

        const speed = Math.max(0, Math.abs(this.velocity) - 0.08) / 1.8;
        const aperture = 1 - 0.84 * speed / (1 + speed);
        const tau = aperture < this.aperture ? 0.035 : 0.120;
        this.aperture = mix(this.aperture, aperture, 1 - Math.exp(-dt / tau));
    }
}

export class SeekFeedbackMotion extends Spring1D {
    constructor() {
        super(1);
    }

    setDragging(dragging) {
        this.target = dragging ? 0.982 : 1;
    }

    step(dt, speed) {
        if (this.settled) {
            this.snap();
            return;
        }
        const [error, velocity] = underdamped(this.value - this.target,
            this.velocity, 28 * speed, 0.64, dt);
        this.value = this.target + error;
        this.velocity = velocity;
    }
}

const fallbackDominant = [0.30, 0.35, 0.44];
export const FALLBACK_PALETTE = {
    dominant: fallbackDominant,
    accent: [0.39, 0.62, 0.92],
    wash: Array(9).fill(fallbackDominant),
    washSurface: null,
};

function clonePalette(palette) {
    if (!palette?.dominant || !palette?.accent)
        return null;
    return {
        dominant: palette.dominant.slice(0, 3),
        accent: palette.accent.slice(0, 3),
        wash: (palette.wash ?? FALLBACK_PALETTE.wash).map(color => color.slice(0, 3)),
        washSurface: palette.washSurface ?? null,
        surface: palette.surface ?? null,
    };
}

function sameColor(from, to) {
    return from.length === to.length && from.every((channel, index) =>
        Math.abs(channel - to[index]) < 0.002);
}

function samePalette(from, to) {
    if (!from || !to)
        return from === to;
    return from.surface === to.surface && from.washSurface === to.washSurface &&
        sameColor(from.dominant, to.dominant) && sameColor(from.accent, to.accent);
}

// Dominant and accent ease into the next cover instead of replacing the tint mid-frame.
export class PaletteCrossfade {
    constructor(duration = 1 / 2.6) {
        this.duration = duration;
        this.progress = 1;
        this.from = null;
        this.to = null;
    }

    get settled() {
        return this.progress >= 1;
    }

    retarget(palette, snapshotWash, animate = true) {
        const next = clonePalette(palette);
        if (!animate || samePalette(this.to, next)) {
            this.to = next;
            if (!animate)
                this.snap();
            return;
        }

        const current = this.sample();
        if (!this.settled && snapshotWash)
            current.washSurface = snapshotWash(current);

        this.from = current;
        this.to = next;
        this.progress = 0;
    }

    snap() {
        this.progress = 1;
        this.from = null;
    }

    step(dt, speed = 1) {
        if (this.settled)
            return false;
        this.progress = Math.min(1, this.progress + Math.max(0, dt) * speed / this.duration);
        if (this.settled)
            this.from = null;
        return true;
    }

    sample() {
        const colors = this.to ?? FALLBACK_PALETTE;
        if (!this.from || this.settled)
            return colors;
        const amount = smootherstep(this.progress);
        const wash = this.from.wash.length === colors.wash.length
            ? this.from.wash.map((color, index) => mixColor(color, colors.wash[index], amount))
            : colors.wash;
        return {
            dominant: mixColor(this.from.dominant, colors.dominant, amount),
            accent: mixColor(this.from.accent, colors.accent, amount),
            wash,
            washSurface: this.to?.washSurface ?? null,
            prevWashSurface: this.from.washSurface ?? null,
            washFade: amount,
        };
    }
}
