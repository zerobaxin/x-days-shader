// ————————————————————————————————————————————————————————————
//  Stratus Drift
//
//  A volumetric flythrough of a stratocumulus deck at golden hour.
//  One stateless pass: no textures, no buffers, no ping-pong.
//
//  Technique
//    · slab raymarch — the cloud deck is a horizontal slab, so the
//      ray is clipped against it analytically before marching. Only
//      the samples that can possibly be inside cloud are taken.
//    · value-noise FBM — a hash-based trilinear value noise, three
//      octaves, sampled in an advected domain. Because the domain
//      streams backward in z the camera can stay bounded while the
//      deck rushes past, which keeps long runs precision-safe.
//    · vertical profile — a rounded billow at the slab base fading
//      into wispy tops, plus a vertical shear of the noise domain
//      (wind shear) so the towers lean with the wind.
//    · Beer / transmittance — each step absorbs exp(-density·step),
//      rays exit early once opaque and empty space is skipped by the
//      density test, so most pixels cost very little.
//    · light march — two probes toward the sun give a soft shadow
//      term, so grazed cloud edges light up while the powder term
//      darkens the faces turned away; the phase term warms the
//      scattering when the view aligns with the sun.
//    · atmosphere — aerial perspective blends far cloud into the
//      golden horizon haze, and the sky gradient plus sun disc are
//      composited through whatever transmittance survives.
//
// OpenGL ES 1.00 friendly: fixed loop bounds, gl_FragCoord /
// gl_FragColor, no bit ops, no recursion.
// ————————————————————————————————————————————————————————————

uniform float iTime;
uniform vec3 iResolution;

#define TIME_PERIOD 3600.0           // wrap time so it can never decay away
#define BASE_Y 1.55                  // cloud slab bottom (world y)
#define TOP_Y  4.30                  // cloud slab top
#define FAR    48.0                  // march limit
#define STEPS  22                    // front-to-back samples

// Sun low on the horizon: long, warm grazing light.
// Literal form of normalize(vec3(0.38, 0.30, 0.87)) — a global const has
// to be a constant expression, which not every ES 1.00 driver will take
// a built-in call for.
const vec3 sunDir = vec3(0.38166, 0.30131, 0.87380);

// ——————————————— hash / 3D value noise ————————————————————————
// Multiply-free mix hash: no sin(), so it stays exact at large
// coordinates and inside mediump.
float hash13(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
}

float vnoise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    float n000 = hash13(i);
    float n100 = hash13(i + vec3(1.0, 0.0, 0.0));
    float n010 = hash13(i + vec3(0.0, 1.0, 0.0));
    float n110 = hash13(i + vec3(1.0, 1.0, 0.0));
    float n001 = hash13(i + vec3(0.0, 0.0, 1.0));
    float n101 = hash13(i + vec3(1.0, 0.0, 1.0));
    float n011 = hash13(i + vec3(0.0, 1.0, 1.0));
    float n111 = hash13(i + vec3(1.0, 1.0, 1.0));
    float a = mix(n000, n100, f.x);
    float b = mix(n010, n110, f.x);
    float c = mix(n001, n101, f.x);
    float d = mix(n011, n111, f.x);
    return mix(mix(a, b, f.y), mix(c, d, f.y), f.z);
}

float fbm3(vec3 p) {
    float s = 0.0;
    float a = 0.5;
    for (int i = 0; i < 3; i++) {
        s += a * vnoise(p);
        p = p * 2.03 + vec3(19.3, 7.7, 11.1);
        a *= 0.5;
    }
    return s * 1.1429;               // renormalise (1/0.875)
}

// Two octaves only — used for the shadow probes, where crisp
// silhouette detail buys nothing and cost is paid per lit sample.
float fbm2(vec3 p) {
    return 0.6667 * vnoise(p) + 0.3333 * vnoise(p * 2.03 + vec3(19.3, 7.7, 11.1));
}

// ——————————————— cloud field ————————————————————————————————
// Anisotropic (flatter vertically), sheared by height, and advected
// by the wind. The xz drift is what makes the deck stream past.
vec3 cloudDomain(vec3 p, float tw) {
    vec3 q = p * vec3(0.34, 0.85, 0.34);
    q.x += (p.y - BASE_Y) * 0.55;               // wind shear
    q.xz += vec2(tw * 0.55, tw * 1.35);         // advection (fast +z)
    return q;
}

// Rounded base, dissolving top.
float vprofile(float h) {
    return smoothstep(0.0, 0.34, h) * (1.0 - smoothstep(0.55, 1.0, h));
}

float densityHi(vec3 p, float tw) {
    float h = (p.y - BASE_Y) / (TOP_Y - BASE_Y);
    if (h < 0.0 || h > 1.0) return 0.0;         // empty space is free
    float f = fbm3(cloudDomain(p, tw));
    return smoothstep(0.49, 0.69, f) * vprofile(h);
}

float densityLo(vec3 p, float tw) {
    float h = (p.y - BASE_Y) / (TOP_Y - BASE_Y);
    if (h < 0.0 || h > 1.0) return 0.0;
    float f = fbm2(cloudDomain(p, tw));
    return smoothstep(0.49, 0.69, f) * vprofile(h);
}

// Two-probe shadow march: exponential transmittance toward the sun.
float sunTransmittance(vec3 p, float tw) {
    float acc = 0.0;
    float s = 0.30;
    for (int i = 0; i < 2; i++) {
        acc += densityLo(p + sunDir * s, tw) * s * 2.4;
        s *= 2.8;
    }
    return exp(-acc * 3.2);
}

// Golden-hour dome, composited behind the deck.
vec3 skyColor(vec3 rd) {
    float up = clamp(rd.y, -1.0, 1.0);
    vec3 horizon = vec3(0.86, 0.60, 0.44);      // dust-hazed glow
    vec3 zenith  = vec3(0.09, 0.24, 0.54);
    vec3 col = mix(horizon, zenith, smoothstep(-0.02, 0.60, up));
    float mu = max(dot(rd, sunDir), 0.0);
    col += vec3(1.00, 0.66, 0.34) * pow(mu, 5.0) * 0.55;    // warm bloom
    col += vec3(1.00, 0.88, 0.66) * pow(mu, 340.0) * 2.6;   // sun disc
    col = mix(col, vec3(0.30, 0.26, 0.24),                 // earth below
              smoothstep(0.0, -0.18, rd.y) * 0.9);
    return col;
}

void main() {
    vec2 uv = (2.0 * gl_FragCoord.xy - iResolution.xy) / max(iResolution.y, 1.0);

    // Wrap time so coordinates never drift out of float precision.
    float tw = mod(iTime, TIME_PERIOD);

    // Camera skims the cloud base and bobs while the advected noise
    // does the flying; it never translates far, so no precision decay.
    vec3 ro = vec3(sin(tw * 0.17) * 1.1,
                   BASE_Y + 0.22 + 0.22 * sin(tw * 0.23),
                   tw * 0.55);

    // Gentle pitch bob plus a slow roll — hovering, not locked off.
    vec2 d = uv;
    float cr = cos(0.05 * sin(tw * 0.19));
    float sr = sin(0.05 * sin(tw * 0.19));
    d = vec2(d.x * cr - d.y * sr, d.x * sr + d.y * cr);
    vec3 rd = normalize(vec3(d * vec2(0.95, 1.0), 1.45) + vec3(0.0, 0.34 + 0.05 * sin(tw * 0.31), 0.0));

    // ——— analytic slab clip: where can this ray even touch cloud? ———
    float t0 = 0.0;
    float t1 = 0.0;
    if (abs(rd.y) > 1e-4) {
        float ta = (BASE_Y - ro.y) / rd.y;
        float tb = (TOP_Y - ro.y) / rd.y;
        t0 = max(min(ta, tb), 0.0);
        t1 = min(max(ta, tb), FAR);
    }
    // rd.y ≈ 0 → the ray never climbs into the slab; t1 stays 0.

    // ——— volumetric march ———
    vec3 acc = vec3(0.0);
    float trans = 1.0;

    if (t1 > t0) {
        float dt = (t1 - t0) / float(STEPS);
        // Dither the first sample so slice banding becomes film grain.
        float jit = hash13(vec3(gl_FragCoord.xy, fract(tw * 7.31)));
        float tStart = t0 + dt * jit;

        for (int i = 0; i < STEPS; i++) {
            float t = tStart + float(i) * dt;
            vec3 p = ro + rd * t;
            float dens = densityHi(p, tw);

            if (dens > 0.004) {
                float toSun = sunTransmittance(p, tw);
                float mu = max(dot(rd, sunDir), 0.0);

                // Scattering: shadowed regions keep sky-blue ambient,
                // grazed-to-lit faces take the warm sun colour.
                vec3 sunTint = mix(vec3(0.52, 0.66, 0.96), vec3(1.15, 0.80, 0.45),
                                   pow(mu, 2.0));
                vec3 scat = sunTint * (0.10 + 2.05 * toSun);
                scat += vec3(0.20, 0.28, 0.42) * 0.34;             // sky fill

                float powder = 1.0 - exp(-dens * 4.5);             // rounded interior
                scat *= 0.42 + 0.88 * powder;

                // Absorption only — the fade keeps the deck from fogging
                // out right at the lens while powder above still uses
                // the true density.
                dens *= smoothstep(0.0, 1.10, t);

                // Aerial perspective: far cloud sinks into the haze.
                scat = mix(vec3(0.46, 0.40, 0.40), scat, exp(-t * 0.026));

                float a = 1.0 - exp(-dens * dt * 4.2);             // Beer
                acc += trans * a * scat;
                trans *= 1.0 - a;
                if (trans < 0.02) break;                           // opaque → done
            }
        }
    }

    vec3 col = skyColor(rd) * trans + acc;

    col = col / (1.0 + col * 0.70);                  // filmic rolloff
    col = pow(max(col, vec3(0.0)), vec3(0.87));      // gamma lift
    col *= 1.0 - 0.32 * smoothstep(0.95, 2.1, length(uv * vec2(0.72, 1.0)));

    gl_FragColor = vec4(col, 1.0);
}
