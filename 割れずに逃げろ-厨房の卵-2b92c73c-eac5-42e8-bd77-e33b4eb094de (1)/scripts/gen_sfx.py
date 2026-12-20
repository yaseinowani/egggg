import os
import wave
import numpy as np

SR = 44100
OUT_DIR = "assets/audio"
os.makedirs(OUT_DIR, exist_ok=True)


def save_wav(filename: str, samples: np.ndarray) -> None:
    peak = np.max(np.abs(samples))
    if peak > 0:
        samples = samples / peak * 0.92
    pcm = np.clip(samples * 32767.0, -32768, 32767).astype(np.int16)
    path = os.path.join(OUT_DIR, filename)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())
    print(f"wrote {path} ({len(samples)/SR:.2f}s)")


def lowpass(x: np.ndarray, cutoff_hz: float) -> np.ndarray:
    rc = 1.0 / (2.0 * np.pi * cutoff_hz)
    dt = 1.0 / SR
    alpha = dt / (rc + dt)
    y = np.zeros_like(x)
    acc = 0.0
    for i in range(len(x)):
        acc += alpha * (x[i] - acc)
        y[i] = acc
    return y


def gen_jump():
    dur = 0.22
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    freq = 260.0 + 480.0 * (1.0 - np.exp(-t * 18.0))
    phase = 2.0 * np.pi * np.cumsum(freq) / SR
    env = np.exp(-t * 14.0) * (1.0 - np.exp(-t * 140.0))
    body = np.sin(phase) * 0.75 + np.sin(phase * 2.0) * 0.25
    # Crisp hollow shell pop at start
    pop = np.sin(2 * np.pi * 920 * t) * np.exp(-t * 65.0) * 0.45
    save_wav("sfx_jump.wav", body * env + pop)


def gen_land():
    dur = 0.14
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    # Warm wooden thud + faint shell tap
    thud = np.sin(2 * np.pi * (145 * np.exp(-t * 18) + 65) * t) * np.exp(-t * 28)
    tap = np.sin(2 * np.pi * 680 * t) * np.exp(-t * 85) * 0.35
    rng = np.random.default_rng(1)
    noise = lowpass(rng.standard_normal(len(t)), 1400) * np.exp(-t * 50) * 0.35
    save_wav("sfx_land.wav", thud * 0.8 + tap + noise)


def gen_dash():
    dur = 0.28
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(2)
    noise = rng.standard_normal(len(t))
    whoosh = lowpass(noise, 2600) - lowpass(noise, 450)
    env = np.sin(np.pi * np.clip(t / dur, 0, 1)) ** 0.7 * np.exp(-t * 4.5)
    # Rising zip tone
    freq = 380.0 + 900.0 * (t / dur) ** 0.6
    phase = 2.0 * np.pi * np.cumsum(freq) / SR
    zip_sig = np.sin(phase) * np.exp(-t * 12.0) * 0.4
    save_wav("sfx_dash.wav", whoosh * env * 1.1 + zip_sig)


def gen_warning():
    dur = 0.38
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    # Tense double-pulse metallic kitchen bell / alert
    p1 = np.exp(-t * 16.0)
    t2 = np.maximum(0.0, t - 0.14)
    p2 = (t >= 0.14).astype(float) * np.exp(-t2 * 14.0)
    sig = (
        np.sin(2 * np.pi * 880 * t) * 0.55
        + np.sin(2 * np.pi * 1320 * t) * 0.35
        + np.sin(2 * np.pi * 1760 * t) * 0.2
    ) * (p1 * 0.75 + p2)
    save_wav("sfx_warning.wav", sig)


def gen_slam():
    dur = 0.45
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(3)
    # Heavy counter boom
    f = 130.0 * np.exp(-t * 16.0) + 42.0
    phase = 2.0 * np.pi * np.cumsum(f) / SR
    boom = np.sin(phase) * np.exp(-t * 10.0)
    # Slap impact transient
    slap = lowpass(rng.standard_normal(len(t)), 2800) * np.exp(-t * 32.0) * 1.2
    # Faint metallic pot rattle after impact
    rattle_env = np.exp(-np.maximum(0, t - 0.02) * 12.0) * (t >= 0.02)
    rattle = (
        np.sin(2 * np.pi * 540 * t) * 0.15
        + np.sin(2 * np.pi * 815 * t) * 0.12
        + np.sin(2 * np.pi * 1190 * t) * 0.08
    ) * rattle_env
    save_wav("sfx_slam.wav", boom * 0.95 + slap * 0.75 + rattle)


def gen_crack():
    dur = 0.92
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(42)
    raw = rng.standard_normal(len(t))
    raw2 = rng.standard_normal(len(t))

    # 1. Heavy low-end impact punch / dramatic taiko thump
    sub_f = 135.0 * np.exp(-t * 22.0) + 36.0
    sub_phase = 2.0 * np.pi * np.cumsum(sub_f) / SR
    sub_punch = np.sin(sub_phase) * np.exp(-t * 7.5) * 1.15
    sub_punch += np.sin(sub_phase * 2.0) * np.exp(-t * 18.0) * 0.35

    # 2. Crisp multi-layered brittle eggshell shatter bursts
    hp_noise = raw - lowpass(raw, 2100)
    mid_snap = lowpass(raw2, 4800) - lowpass(raw2, 950)
    cracks = np.zeros_like(t)
    for offset, decay, amp in [
        (0.000, 130.0, 1.35),
        (0.018, 150.0, 1.05),
        (0.042, 115.0, 0.95),
        (0.072, 100.0, 0.78),
        (0.110, 90.0, 0.60),
        (0.160, 75.0, 0.42),
    ]:
        dt = np.maximum(0.0, t - offset)
        mask = (t >= offset).astype(float)
        cracks += (hp_noise * 0.75 + mid_snap * 0.55) * mask * np.exp(-dt * decay) * amp

    # Hollow shell resonant pop right at impact
    shell_pop = (
        np.sin(2 * np.pi * (620 * np.exp(-t * 14.0) + 180) * t) * np.exp(-t * 32.0) * 0.65
        + np.sin(2 * np.pi * 1420 * t) * np.exp(-t * 75.0) * 0.40
    )

    # 3. Juicy wet yolk & albumen splat / squelch
    splat_t = np.maximum(0.0, t - 0.032)
    splat_mask = (t >= 0.032).astype(float)
    wet_band = lowpass(raw2, 1350) - lowpass(raw2, 240)
    # Modulated squelch envelope for liquid splash texture
    squelch_mod = 0.68 + 0.32 * np.sin(2 * np.pi * 26.0 * splat_t)
    splat = wet_band * splat_mask * np.exp(-splat_t * 6.8) * squelch_mod * 1.15

    # Secondary splash droplets pattering on wooden counter
    droplets = np.zeros_like(t)
    for offset, freq, amp in [
        (0.14, 780, 0.28),
        (0.21, 960, 0.24),
        (0.27, 680, 0.22),
        (0.34, 1120, 0.18),
        (0.41, 840, 0.14),
    ]:
        dt = np.maximum(0.0, t - offset)
        mask = (t >= offset).astype(float)
        f_drop = freq * (1.0 + 0.45 * (1.0 - np.exp(-dt * 45.0)))
        droplets += np.sin(2 * np.pi * f_drop * dt) * mask * np.exp(-dt * 55.0) * amp

    # Soft saturation for extra punch and loudness
    mix = sub_punch + cracks + shell_pop + splat + droplets
    mix = np.tanh(mix * 1.25)
    save_wav("sfx_crack.wav", mix)


def gen_near_miss():
    dur = 0.34
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    # Bright ascending two-note Japanese pentatonic chime (E5 -> B5)
    n1 = np.sin(2 * np.pi * 659.25 * t) * np.exp(-t * 14.0) * 0.6
    t2 = np.maximum(0.0, t - 0.075)
    m2 = (t >= 0.075).astype(float)
    n2 = (
        np.sin(2 * np.pi * 987.77 * t2) * 0.65
        + np.sin(2 * np.pi * 1975.5 * t2) * 0.2
    ) * m2 * np.exp(-t2 * 11.0)
    save_wav("sfx_near_miss.wav", n1 + n2)


def gen_click():
    dur = 0.09
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    # Crisp wooden hyoshigi-style click
    sig = (
        np.sin(2 * np.pi * 1150 * t) * 0.6
        + np.sin(2 * np.pi * 2380 * t) * 0.35
    ) * np.exp(-t * 65.0)
    save_wav("sfx_click.wav", sig)


def gen_knife():
    dur = 0.32
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(5)
    raw = rng.standard_normal(len(t))
    # Metallic whistling blade spin + sharp steel ring
    whoosh = (lowpass(raw, 4200) - lowpass(raw, 900)) * np.sin(np.pi * np.clip(t / dur, 0, 1)) ** 0.8
    ring = (
        np.sin(2 * np.pi * (2450 - 380 * t / dur) * t) * 0.45
        + np.sin(2 * np.pi * (3780 - 420 * t / dur) * t) * 0.25
    ) * np.exp(-t * 11.0)
    save_wav("sfx_knife.wav", whoosh * 0.65 + ring * 0.55)


def gen_steam():
    dur = 0.72
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(6)
    raw = rng.standard_normal(len(t))
    # Pressurized hot steam hiss (bandpass-ish bright noise with punchy attack)
    hiss = lowpass(raw, 6500) - lowpass(raw, 1100)
    env = (1.0 - np.exp(-t * 38.0)) * np.exp(-t * 2.8)
    # Subtle low pipe rumble
    rumble = lowpass(raw, 280) * env * 0.35
    save_wav("sfx_steam.wav", hiss * env * 0.95 + rumble)


def gen_just_dodge():
    dur = 0.42
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    # Crisp shamisen/suzu-inspired triumphant 3-note flash chord (E5 -> B5 -> E6)
    n1 = np.sin(2 * np.pi * 659.25 * t) * np.exp(-t * 12.0) * 0.45
    t2 = np.maximum(0.0, t - 0.045)
    m2 = (t >= 0.045).astype(float)
    n2 = np.sin(2 * np.pi * 987.77 * t2) * m2 * np.exp(-t2 * 10.0) * 0.5
    t3 = np.maximum(0.0, t - 0.09)
    m3 = (t >= 0.09).astype(float)
    n3 = (
        np.sin(2 * np.pi * 1318.5 * t3) * 0.55
        + np.sin(2 * np.pi * 2637.0 * t3) * 0.22
    ) * m3 * np.exp(-t3 * 8.5)
    save_wav("sfx_just_dodge.wav", n1 + n2 + n3)


def gen_fire_burst():
    dur = 0.88
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(7)
    raw = rng.standard_normal(len(t))
    raw2 = rng.standard_normal(len(t))

    # 1. Punchy gas ignition woosh/boom at onset
    f_ign = 165.0 * np.exp(-t * 14.0) + 52.0
    phase_ign = 2.0 * np.pi * np.cumsum(f_ign) / SR
    ignition = np.sin(phase_ign) * np.exp(-t * 9.5) * 0.85

    # 2. Deep roaring flame turbulence (low-mid bandpassed noise)
    roar_low = lowpass(raw, 480)
    roar_mid = lowpass(raw2, 1950) - lowpass(raw2, 340)
    env = (1.0 - np.exp(-t * 28.0)) * np.exp(-t * 2.15)
    # Fluttering flame modulation
    flutter = 0.78 + 0.22 * np.sin(2 * np.pi * 17.5 * t) * np.cos(2 * np.pi * 6.3 * t)
    roar = (roar_low * 1.15 + roar_mid * 0.72) * env * flutter

    # 3. Crisp ember crackles
    hp = raw2 - lowpass(raw2, 3400)
    crackle = np.zeros_like(t)
    for offset, amp in [(0.04, 0.55), (0.11, 0.42), (0.19, 0.48), (0.28, 0.36), (0.41, 0.28), (0.55, 0.22)]:
        dt = np.maximum(0.0, t - offset)
        mask = (t >= offset).astype(float)
        crackle += hp * mask * np.exp(-dt * 95.0) * amp

    mix = np.tanh((ignition + roar + crackle) * 1.15)
    save_wav("sfx_fire_burst.wav", mix)


def gen_pan_clatter():
    dur = 0.78
    t = np.linspace(0, dur, int(SR * dur), endpoint=False)
    rng = np.random.default_rng(8)
    raw = rng.standard_normal(len(t))

    # Heavy cast-iron metallic clang with 3 staggered tumbling bounces
    sig = np.zeros_like(t)
    bounces = [
        (0.00, 1.00, 1.00),
        (0.19, 0.62, 1.06),
        (0.35, 0.38, 1.12),
    ]
    # Inharmonic cast-iron skillet modal frequencies
    modes = [
        (295.0, 0.55, 9.5),
        (568.0, 0.48, 11.5),
        (912.0, 0.38, 14.0),
        (1465.0, 0.28, 18.0),
        (2140.0, 0.18, 24.0),
    ]
    impact_noise = lowpass(raw, 4200) - lowpass(raw, 600)
    for offset, amp, pitch_mult in bounces:
        dt = np.maximum(0.0, t - offset)
        mask = (t >= offset).astype(float)
        hit = np.zeros_like(t)
        for freq, m_amp, decay in modes:
            hit += np.sin(2 * np.pi * (freq * pitch_mult) * dt) * np.exp(-dt * decay) * m_amp
        # Wooden counter thump + sharp metallic transient
        thump = np.sin(2 * np.pi * (120 * np.exp(-dt * 24) + 55) * dt) * np.exp(-dt * 22) * 0.45
        clack = impact_noise * np.exp(-dt * 48.0) * 0.55
        sig += (hit + thump + clack) * mask * amp

    mix = np.tanh(sig * 1.1)
    save_wav("sfx_pan_clatter.wav", mix)


if __name__ == "__main__":
    gen_jump()
    gen_land()
    gen_dash()
    gen_warning()
    gen_slam()
    gen_crack()
    gen_near_miss()
    gen_click()
    gen_knife()
    gen_steam()
    gen_just_dodge()
    gen_fire_burst()
    gen_pan_clatter()

