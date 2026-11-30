// Checks the page's own model code against the NEC-2 reference data and
// rebuilds every tuner solution from ideal parts.
// It also guards fixes that must not come back: the matching rule in both modes
// (v3.3.1), the tuner's "no match" reasons (v3.3.1), the 1:1 under Advanced with its
// counterpoise warning, and the tuner button showing ON or OFF (v3.3.2).
//
// Requires:  npm i playwright   (and a Chromium for it)
// Run:       node validation/check_v3.mjs
//
// Exits non-zero (and so blocks publishing) when the page throws an error, a
// tuner solution does not rebuild to 50 Ω, or the model drifts outside the
// LIMITS below.  The "extra" block is informational only.
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
const { chromium } = createRequire(import.meta.url)('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));
const ref  = JSON.parse(fs.readFileSync(path.join(here, 'data', 'nec_reference.json')));

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
await page.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
await page.goto('file://' + path.join(here, '..', 'antenna_impedance.html'));

const out = await page.evaluate(ref => {
  const F = ref.bands_hz, o = {};
  VF = 1.0;                                    // the NEC reference is bare wire
  const swr = (z, r) => swr50({ R: z.R / r, X: z.X / r });
  // RMS error of |Z| (as a percentage) and how well the SWR<2 windows coincide
  function compare(pairs, ratios) {
    let se = 0, n = 0, both = 0, either = 0;
    for (const [m, ref] of pairs) {
      se += Math.log10(Math.hypot(m.R, m.X) / Math.hypot(ref.R, ref.X)) ** 2; n++;
      for (const r of ratios) {
        const a = swr(ref, r) < 2, b = swr(m, r) < 2;
        if (a && b) both++;
        if (a || b) either++;
      }
    }
    return { points: n, rmsErrorPct: +(100 * (10 ** Math.sqrt(se / n) - 1)).toFixed(1),
             zoneAgreementPct: either ? Math.round(100 * both / either) : null, zonePoints: either };
  }
  let P = [];
  for (const b in ref.mono) for (const [L, r, x] of ref.mono[b]) P.push([calcZwireComplex(L, F[b]), { R: r, X: x }]);
  o.endFedIdealGround = compare(P, [49, 1]);
  P = [];
  for (const k in ref.ocf) { const [b, Lw] = k.split('@'); for (const [p, r, x] of ref.ocf[k]) P.push([calcDipoleZ(p, +Lw, F[b]), { R: r, X: x }]); }
  o.offCentreFed = compare(P, [1, 4, 6]);
  cpEnabled = true; P = [];
  for (const k in ref.cp) { const [b, cp] = k.split('@'); cpLengthM = +cp; for (const [L, r, x] of ref.cp[k]) P.push([calcZcomplex(L, F[b]), { R: r, X: x }]); }
  o.endFedWithCounterpoise = compare(P, [49, 9, 1]);
  cpEnabled = false;

  // Dipole height over ground, against NEC with average soil (20.2 m wire)
  P = [];
  for (const k in ref.height_real) {
    const [b, h] = k.split('@');
    dipHeightOn = true; dipHeightM = +h;
    for (const [p, r, x] of ref.height_real[k]) P.push([calcDipoleZ(p, 20.2, F[b]), { R: r, X: x }]);
  }
  dipHeightOn = false;
  o.dipoleOverGround = compare(P, [1, 4, 6]);

  // Informational extras: other bands, other wire sizes, insulated wire
  const FX = { ...F, ...ref.wide_hz }, x = {};
  const mono = (rows, f) => compare(rows.map(([L, r, xx]) => [calcZwireComplex(L, f), { R: r, X: xx }]), [49, 1]);
  for (const k in ref.wide) x['band ' + k] = mono(ref.wide[k], FX[k]);
  for (const k in ref.diam) { const [b, r] = k.split('@'); x[`${b}, ${(+r * 2000).toFixed(1)} mm wire (tool assumes 1 mm)`] = mono(ref.diam[k], FX[b]); }
  for (const b of ['40m', '10m']) {
    let best = null;
    for (let v = 0.94; v <= 1.0001; v += 0.0025) {
      VF = v;
      const c = mono(ref.ins[b], FX[b]);
      if (!best || c.rmsErrorPct < best.rmsErrorPct) best = { ...c, bestVelocityFactor: +v.toFixed(4) };
    }
    VF = 1.0;
    best.sheathFormulaVF = +(1 / Math.sqrt(1 + ref.ins.series_l_h_per_m * C / wireZ0(FX[b]))).toFixed(4);
    x[`${b}, PVC-insulated`] = best;
  }
  o.extra = x;

  // Low bands (160 m and 80 m). Informational figures, plus one hard rule: the model must
  // return a finite impedance with positive resistance at every point.
  const FL = ref.low_hz, low = {};
  let bad = 0;
  const sane = z => Number.isFinite(z.R) && Number.isFinite(z.X) && z.R > 0;
  // RMS error of the resistance alone (the height correction only changes resistance)
  const rErr = ps => +(100 * (10 ** Math.sqrt(ps.reduce((s, [m, r]) => s + Math.log10(m.R / r.R) ** 2, 0) / ps.length) - 1)).toFixed(1);
  const pairs = (rows, fn) => rows.map(([x0, r, xx]) => { const z = fn(x0); if (!sane(z)) bad++; return [z, { R: r, X: xx }]; });
  for (const b in FL) {
    low[`${b} end-fed, ideal return`] = compare(pairs(ref.wide[b], L => calcZwireComplex(L, FL[b])), [49, 1]);
    for (const k in ref.low_ocf) {
      const [kb, Lw] = k.split('@'); if (kb !== b) continue;
      low[`${b} off-centre-fed, ${Lw} m wire`] = compare(pairs(ref.low_ocf[k], p => calcDipoleZ(p, +Lw, FL[b])), [1, 4, 6]);
    }
    cpEnabled = true;
    for (const k in ref.low_cp) {
      const [kb, cp] = k.split('@'); if (kb !== b) continue;
      cpLengthM = +cp;
      low[`${b} end-fed, ${cp} m counterpoise`] = compare(pairs(ref.low_cp[k], L => calcZcomplex(L, FL[b])), [49, 9, 1]);
    }
    cpEnabled = false;
    for (const k in ref.low_height) {
      const [kb, Lw, h] = k.split('@'); if (kb !== b) continue;
      dipHeightOn = false;
      const freeP = pairs(ref.low_height[k], p => calcDipoleZ(p, +Lw, FL[b])), free = compare(freeP, [1, 4, 6]);
      dipHeightOn = true; dipHeightM = +h;
      const corrP = pairs(ref.low_height[k], p => calcDipoleZ(p, +Lw, FL[b])), corrected = compare(corrP, [1, 4, 6]);
      dipHeightOn = false;
      low[`${b} dipole ${Lw} m at ${h} m over ground`] = { ...corrected, resistanceErrorPct: rErr(corrP),
        freeSpaceModelErrorPct: free.rmsErrorPct, freeSpaceResistanceErrorPct: rErr(freeP) };
    }
  }
  // The 40-10 m height cases against NEC's Sommerfeld ground, by height in wavelengths
  const hs = {};
  for (const k in ref.height_sommerfeld) {
    const [b, h] = k.split('@'), wl = (+h / (C / F[b])).toFixed(2);
    dipHeightOn = false;
    const freeP = pairs(ref.height_sommerfeld[k], p => calcDipoleZ(p, 20.2, F[b]));
    dipHeightOn = true; dipHeightM = +h;
    const corrP = pairs(ref.height_sommerfeld[k], p => calcDipoleZ(p, 20.2, F[b]));
    dipHeightOn = false;
    hs[`${b} at ${h} m (${wl} wavelengths)`] = { resistanceErrorPct: rErr(corrP), freeSpaceResistanceErrorPct: rErr(freeP),
      rmsErrorPct: compare(corrP, [1]).rmsErrorPct, freeSpaceModelErrorPct: compare(freeP, [1]).rmsErrorPct };
  }
  o.heightAgainstSommerfeld = hs;
  o.lowBands = low;

  // The low-height warning: named bands when the wire is under 0.15 wavelengths, silent otherwise
  const on = names => BANDS.forEach(b2 => { b2.on = names.includes(b2.name); });
  const keep = BANDS.map(b2 => b2.on);
  dipHeightOn = true; dipHeightM = 10; on(['80m', '40m', '20m']);
  const w1 = heightWarningText();
  dipHeightM = 20; on(['40m', '20m']);
  const w2 = heightWarningText();
  dipHeightOn = false; dipHeightM = 2; on(['160m']);
  const w3 = heightWarningText();
  BANDS.forEach((b2, i) => { b2.on = keep[i]; }); dipHeightM = 10;
  o.heightWarning = { lowOn80mOnly: w1.includes('80m') && !w1.includes('40m') && !w1.includes('20m'), silentWhenHigh: w2 === '', silentWhenOff: w3 === '' };
  o.lowBandPointsNotSane = bad;

  // Tuner: rebuild each returned L-network from ideal parts and see what the radio gets
  function rebuilt(Z, sol) {
    const inv = p => { const d = p.r * p.r + p.i * p.i; return { r: p.r / d, i: -p.i / d }; };
    const xs = sol.seriesEl.type === 'none' ? 0 : sol.seriesEl.X;
    const bp = sol.shuntEl.type  === 'none' ? 0 : sol.shuntEl.B;
    let z = { r: Z.R, i: Z.X };
    if (sol.topology === 'series→shunt') { z.i += xs; z = inv(z); z.i += bp; z = inv(z); }
    else                                  { z = inv(z); z.i += bp; z = inv(z); z.i += xs; }
    return { R: z.r, X: z.i };
  }
  const t = { solutions: 0, wrong: 0, limitViolations: 0, noSolution: 0, worstSwr: 1 };
  for (const f of [1.9e6, 3.65e6, 7.15e6, 14.175e6, 28.85e6, 51e6])
    for (const R of [3, 5, 12.5, 25, 40, 49, 50, 51, 75, 100, 200, 450, 1000, 3000])
      for (const X of [-2000, -500, -100, -25, 0, 25, 100, 500, 2000])
        for (const [Lmax, Cmax] of [[4, 500], [24, 1200], [60, 3500], [1e6, 1e9]]) {
          const s = solveL({ R, X }, f, Lmax, Cmax);
          if (!s.matched) { t.noSolution++; continue; }
          t.solutions++;
          const w = swr50(rebuilt({ R, X }, s));
          t.worstSwr = Math.max(t.worstSwr, w);
          if (w > 1.02) t.wrong++;
          for (const el of [s.seriesEl, s.shuntEl]) {
            if (el.type === 'L' && el.val > Lmax * 1.001) t.limitViolations++;
            if (el.type === 'C' && el.val > Cmax * 1.001) t.limitViolations++;
          }
        }
  t.worstSwr = +t.worstSwr.toFixed(4);
  o.tuner = t;

  // Matching rule (v3.3.1): a point counts as matched only when the radio really sees under the
  // zone's limit — 2:1, or 3:1 for the 49:1 with the tuner on — in both modes, with the tuner off
  // and with every preset. Before v3.3.1 Dipole mode compared the raw SWR with the tuner's
  // rating, which counted points the tuner had rejected.
  const keepT = [tunerEnabled, tunerPreset, cpEnabled, VF], keepZ = ZONES.map(z => z.on), keepD = DIPOLE_ZONES.map(z => z.on);
  VF = 0.975; cpEnabled = false;
  ZONES.forEach(z => { z.on = true; }); DIPOLE_ZONES.forEach(z => { z.on = true; });
  const m = { checked: 0, matched: 0, endFedWrong: 0, dipoleWrong: 0, example: null };
  for (const [on, preset] of [[false, 'external'], [true, 'internal'], [true, 'external'], [true, 'widerange']]) {
    tunerEnabled = on; tunerPreset = preset;
    for (const band of BANDS) {
      const lam = C / band.freq;
      for (let k = 0; k <= 24; k++) {
        const L = lam * (0.15 + 1.1 * k / 24);
        const Zc = calcZwireComplex(L, band.freq);
        for (const z of ZONES) {
          m.checked++;
          if (!inZone(Zc, z, band.freq)) continue;
          m.matched++;
          const lim = (!tunerEnabled && z.rawSwrLimit) ? z.rawSwrLimit : (z.swrLimit || 2.0);
          const s = swrAtRadio(Zc, z, band.freq);
          if (!(s < lim)) { m.endFedWrong++; m.example = m.example || `end-fed ${band.name} ${L.toFixed(2)} m ${z.label}: radio sees ${s.toFixed(2)}:1`; }
        }
      }
      for (const Lt of [lam / 2, lam, 1.5 * lam]) for (let pc = 2; pc <= 50; pc += 4) {
        const Zc = calcDipoleZ(pc / 100, Lt, band.freq);
        for (const dz of DIPOLE_ZONES) {
          m.checked++;
          if (!inDipoleZone(Zc, dz, band.freq)) continue;
          m.matched++;
          const s = swrAfterDipoleZone(Zc, dz, band.freq);
          if (!(s < (dz.swrLimit || 2.0))) { m.dipoleWrong++; m.example = m.example || `dipole ${band.name} ${Lt.toFixed(1)} m at ${pc}% ${dz.label}: radio sees ${s.toFixed(2)}:1`; }
        }
      }
    }
  }
  o.matchingRule = m;

  // Tuner "no match" reasons (v3.3.1): each gate is named, and a load the tuner can match gets none.
  tunerEnabled = true;
  const r = {};
  tunerPreset = 'external';
  r.beyondRating = tunerRejectReason({ R: 1000, X: 0 }, [ZONES[2]], 7.15e6).startsWith("Beyond the tuner's 10:1");
  tunerPreset = 'custom'; const keepQ = tunerCustom.Qmax; tunerCustom.Qmax = 1;
  r.qCheck = tunerRejectReason({ R: 10, X: 40 }, [ZONES[2]], 7.15e6).startsWith('Match unlikely');
  tunerCustom.Qmax = keepQ;
  tunerPreset = 'external';
  let lc = null;                                  // a load inside the rating that the 24 µH / 1200 pF limits cannot reach
  for (let s = 1.5; s <= 10 && !lc; s += 0.5) for (let a = 0; a < 2 * Math.PI && !lc; a += 0.05) {
    const g = (s - 1) / (s + 1), gr = g * Math.cos(a), gi = g * Math.sin(a), d = (1 - gr) ** 2 + gi * gi;
    const Za = { R: 50 * (1 - gr * gr - gi * gi) / d, X: 50 * 2 * gi / d };
    if (canTune(Za, getTunerParams()) && !solveL(Za, 1.9e6, 24, 1200).matched) lc = Za;
  }
  r.lcLimits = !!lc && tunerRejectReason(lc, [ZONES[2]], 1.9e6).startsWith("Outside the tuner's L/C limits");
  r.matchableGetsNone = tunerRejectReason({ R: 2400, X: 900 }, [ZONES[0]], 7.15e6) === '';
  o.tunerReasons = r;

  [tunerEnabled, tunerPreset, cpEnabled, VF] = keepT;
  ZONES.forEach((z, i) => { z.on = keepZ[i]; }); DIPOLE_ZONES.forEach((z, i) => { z.on = keepD[i]; });
  return o;
}, ref);

// The 1:1 lives under Advanced / Experimental (v3.3.2) with a warning while the counterpoise is
// off, and the tuner button says whether the tuner is on. Checked on the page itself, so a
// layout change cannot quietly undo either.
out.controls = await page.evaluate(() => {
  const z2 = ZONES.find(z => z.id === 'z2'), keep = [z2.on, cpEnabled];
  const warn = () => getComputedStyle(document.getElementById('oneToOneWarn')).display;
  const label = () => document.getElementById('tunerToggleLabel').textContent.trim();
  const c = {
    oneToOneUnderAdvanced: !!document.querySelector('#advancedWrap #z2Btn'),
    oneToOneNotInMainRow: !document.querySelector('#zoneBtns #z2Btn'),
  };
  z2.on = true; cpEnabled = false; draw();
  c.warningWithoutCounterpoise = warn() === 'block';
  cpEnabled = true; draw();
  c.noWarningWithCounterpoise = warn() === 'none';
  z2.on = keep[0]; cpEnabled = keep[1]; draw();
  const btn = document.getElementById('tunerToggleBtn'), before = tunerEnabled;
  c.labelMatchesState = label() === (tunerEnabled ? 'Tuner ON' : 'Tuner OFF');
  btn.click();
  c.labelFollowsToggle = tunerEnabled !== before && label() === (tunerEnabled ? 'Tuner ON' : 'Tuner OFF');
  btn.click();
  return c;
});

// Light and dark: the header button switches; in the dark the graph's colours are turned,
// in the light they are used exactly as written.
out.theme = await page.evaluate(() => {
  const theme = () => document.documentElement.dataset.theme;
  const start = theme();
  document.querySelector('.theme-toggle').click();
  const dark = {
    switched: theme() === 'dark' && theme() !== start,
    remembered: localStorage.getItem('tf5nn-theme') === 'dark',
    pageIsDark: getComputedStyle(document.body).backgroundColor === 'rgb(15, 25, 23)',
    curveLifted: themed('#0d3fc3') !== '#0d3fc3',
    groundTurned: themed('#ffffff') !== '#ffffff',
    bandButtonTurned: document.querySelector('.band-btn').style.getPropertyValue('--c') !== document.querySelector('.band-btn').dataset.c,
  };
  document.querySelector('.theme-toggle').click();
  return { ...dark, backToLight: theme() === 'light', lightAsWritten: themed('#0d3fc3') === '#0d3fc3' && themed('#ffffff') === '#ffffff' };
});

console.log(JSON.stringify(out, null, 2));
console.log('page errors:', errors.length ? errors : 'none');
await browser.close();

// Pass/fail limits: [max RMS error %, min zone agreement %]
const LIMITS = {
  endFedIdealGround:      [6, 85],
  offCentreFed:           [16, 80],
  endFedWithCounterpoise: [14, 65],
  dipoleOverGround:       [16, 60],
};
const failures = [...errors.map(e => 'page error: ' + e)];
for (const [k, [maxErr, minZone]] of Object.entries(LIMITS)) {
  const r = out[k];
  if (r.rmsErrorPct > maxErr)        failures.push(`${k}: RMS error ${r.rmsErrorPct}% > ${maxErr}%`);
  if (r.zoneAgreementPct < minZone)  failures.push(`${k}: zone agreement ${r.zoneAgreementPct}% < ${minZone}%`);
}
if (out.lowBandPointsNotSane)  failures.push(`low bands: ${out.lowBandPointsNotSane} points where the model is not finite or has R <= 0`);
if (!Object.values(out.heightWarning).every(Boolean)) failures.push('height warning: ' + JSON.stringify(out.heightWarning));
if (!Object.values(out.theme).every(Boolean)) failures.push('light and dark: ' + JSON.stringify(out.theme));
if (out.tuner.wrong)           failures.push(`tuner: ${out.tuner.wrong} solutions do not rebuild to 50 Ω`);
if (out.tuner.limitViolations) failures.push(`tuner: ${out.tuner.limitViolations} solutions exceed the L/C limits`);
if (out.matchingRule.endFedWrong || out.matchingRule.dipoleWrong)
  failures.push(`matching rule: ${out.matchingRule.endFedWrong} end-fed and ${out.matchingRule.dipoleWrong} dipole points counted as matched ` +
                `although the radio sees the limit or worse (e.g. ${out.matchingRule.example})`);
if (!out.matchingRule.matched) failures.push('matching rule: no matched points at all, so the check proved nothing');
if (!Object.values(out.tunerReasons).every(Boolean)) failures.push('tuner reasons: ' + JSON.stringify(out.tunerReasons));
if (!Object.values(out.controls).every(Boolean)) failures.push('controls: ' + JSON.stringify(out.controls));
console.log(failures.length ? 'FAILED\n - ' + failures.join('\n - ') : 'ALL CHECKS PASSED');
process.exit(failures.length ? 1 : 0);
