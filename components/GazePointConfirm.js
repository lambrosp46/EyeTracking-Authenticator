import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Dimensions,
  Image,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';

import settings from '../config/settings.json';
import { cmToPoints, pointsToCm } from '../utils/gazeMapping';
import { describeDrift, fitDriftCorrection } from '../utils/driftFit';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (v) => {
  const a = [...v].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

// These MUST match PointSelector's sizing exactly. PointSelector sizes its box
// to the image's true aspect ratio so the image fills it edge to edge, and
// normalises taps against that box. If this view letterboxed the image instead
// (resizeMode 'contain' inside a flexible container), gaze would be normalised
// against the container including the empty bars, and every confirmed point
// would land offset from where the user actually looked.
const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get('window');
const BOX_WIDTH = SCREEN_WIDTH * settings.pointSelector.screenCoverage;
const MAX_BOX_HEIGHT = SCREEN_HEIGHT * 1.5;

/**
 * Confirms the freshly-tapped password points by having the user look at them.
 *
 * Why gaze-confirm instead of a second tap pass: tapping twice only proves the
 * user can repeat a tap. Looking at the points proves the points are actually
 * reachable *by gaze* at this user's accuracy — which is the thing that decides
 * whether they'll ever be able to log in. A point that sits too close to a
 * screen edge, or two points closer together than the gaze error, fails here at
 * registration instead of silently becoming an un-loginable account.
 *
 * Capture is dwell-based. Gaze samples are buffered over a sliding window; when
 * every sample in the window sits within `stabilityRadiusCm` of their centroid,
 * that centroid is committed as a fixation. The gaze then has to travel beyond
 * `releaseRadiusCm` before the next point can be captured, so one long stare
 * can't register as several points.
 */
export default function GazePointConfirm({
  imageUri,
  tracker,
  expectedCount = settings.pointSelector.maxPoints,
  onComplete,
  onCancel,
  title,
  subtitle,
  // Overrides for settings.gazeConfirm. Registration passes nothing and gets
  // the defaults; login passes settings.gazeAuth so the two passes can be
  // tuned independently. Registration's gaze pass is a feasibility check on
  // points the user has just tapped, while login's IS the credential, so it
  // wants a tighter dwell and no on-screen trace of where the user looked.
  config,
  showUndo = true,
  showReset = true,
  // Called with true/false while drift-check dots are on screen (login pauses
  // its attempt timer meanwhile).
  onDriftBusyChange,
  // Called when the drift check cannot be measured even after the extra
  // rounds (the user kept moving, or the calibration no longer fits). The
  // screen should offer a new calibration. Without it the screen goes on
  // without a correction, as before.
  onDriftFailed,
  // REGISTRATION ONLY: the points the user just tapped (normalized, in order).
  // With them the screen knows which point is expected next, so it can
  //  - ignore a fixation that is not on that point (cfg.ignoreOffTarget), and
  //  - show the tapped points on request (cfg.allowRevealPoints).
  // Login must NEVER pass this: per-point feedback there would turn the
  // 5-point secret into five 1-point guesses (see AuthPointsScreen).
  expectedPoints,
}) {
  // `config` comes straight from a settings.json import, so its identity is
  // stable across renders and this memo effectively runs once per mount.
  const cfg = useMemo(() => ({ ...settings.gazeConfirm, ...(config ?? {}) }), [config]);

  const hasExpected = Array.isArray(expectedPoints) && expectedPoints.length > 0;
  const filterOffTarget = hasExpected && cfg.ignoreOffTarget === true;
  const canReveal = hasExpected && cfg.allowRevealPoints === true;
  // Same tolerance the final verification uses, so a point accepted here is
  // also accepted there.
  const offTargetToleranceCm =
    cfg.offTargetToleranceCm ?? cfg.matchToleranceCm ?? settings.pointSelector.dotDiameterCm;
  const expectedRef = useRef(expectedPoints);
  expectedRef.current = expectedPoints;
  const [revealed, setRevealed] = useState(false);
  // Brief "that is not point N" hint after an ignored fixation.
  const [offTargetHint, setOffTargetHint] = useState(false);
  const offTargetTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(offTargetTimerRef.current), []);
  // Ignored fixations for the point currently expected. Without a cap, a point
  // the user can never hit by gaze would be ignored forever: the attempt never
  // ends, maxAttempts never applies, and registration stops proving the point
  // is reachable. After maxIgnoredPerPoint misses the closest one is recorded,
  // so the normal verification fails it with the usual message.
  const ignoredRef = useRef({ index: -1, count: 0, best: null });
  const clearIgnored = () => {
    ignoredRef.current = { index: -1, count: 0, best: null };
  };

  const [captured, setCaptured] = useState([]);
  const [imageRect, setImageRect] = useState(null);
  const [boxSize, setBoxSize] = useState({ width: BOX_WIDTH, height: BOX_WIDTH });
  const [dwellProgress, setDwellProgress] = useState(0);
  const [armed, setArmed] = useState(true);

  // ---- drift check -------------------------------------------------------
  // Before any point is captured, the user looks at a few fixed, neutral dots
  // (the same for everyone, unrelated to the password). Their landing offsets
  // - measured NOW, in the pose the points will be looked at in - give a
  // correction (shift + vertical scale, utils/driftFit.js) applied to all gaze
  // until this screen closes. It catches whatever shifted the mapping since
  // calibration: a pose change, ARKit drift, or an over-eager head-pose
  // correction (pilot: a uniform 2.2 cm shift; later: the top of the image
  // reading 0.8-1.9 cm low while the bottom was right).
  const driftCfg = cfg.driftCheck ?? {};
  const useDrift = driftCfg.enabled === true && typeof tracker.setDriftCorrection === 'function';
  const [driftPhase, setDriftPhase] = useState(useDrift ? 'pending' : 'done'); // pending | running | done
  const [driftDot, setDriftDot] = useState(null); // { nx, ny, n, total, collecting }
  const trackerRef = useRef(tracker);
  trackerRef.current = tracker;
  const imageRectRef = useRef(null);

  const imageRef = useRef(null);
  const bufferRef = useRef([]);
  const lastCaptureRef = useRef(null);
  const capturedRef = useRef([]);
  const stableCountRef = useRef(0);

  // Same aspect-ratio derivation as PointSelector.
  useEffect(() => {
    if (!imageUri) return;
    Image.getSize(
      imageUri,
      (naturalWidth, naturalHeight) => {
        const aspect = naturalWidth / naturalHeight;
        let width = BOX_WIDTH;
        let height = width / aspect;
        if (height > MAX_BOX_HEIGHT) {
          height = MAX_BOX_HEIGHT;
          width = height * aspect;
        }
        setBoxSize({ width, height });
      },
      (error) => {
        console.warn('GazePointConfirm: could not read image size', error);
        setBoxSize({ width: BOX_WIDTH, height: BOX_WIDTH });
      }
    );
  }, [imageUri]);

  useEffect(() => {
    imageRectRef.current = imageRect;
    if (imageRect) streamEvent('imageRect', { rect: imageRect });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageRect]);

  // false once this screen unmounts: every running check stops.
  const aliveRef = useRef(true);
  // The correction currently applied (to restore it when a re-check fails).
  const correctionRef = useRef(null);
  // True while dots are on screen; the login screen pauses its attempt timer.
  const driftBusyRef = useRef(false);
  const onDriftBusyChangeRef = useRef(onDriftBusyChange);
  onDriftBusyChangeRef.current = onDriftBusyChange;
  const setBusy = (busy) => {
    // A (re-)check changes the mapping: earlier misses no longer count.
    clearIgnored();
    driftBusyRef.current = busy;
    setDriftPhase(busy ? 'running' : 'done');
    if (!busy) setDriftDot(null);
    onDriftBusyChangeRef.current?.(busy);
  };
  const setCorrection = (c) => {
    correctionRef.current = c;
    trackerRef.current.setDriftCorrection(c);
    streamEvent('correction', { correction: c ?? null });
  };

  // Gaze stream (offline replay): everything the tracker sees while this
  // screen is open, plus the events below (drift dots, fits, captures).
  const streamEvent = (type, data) => trackerRef.current.streamEvent?.(type, data);
  useEffect(() => {
    const mode = hasExpected ? 'register' : config ? 'login' : 'confirm';
    trackerRef.current.startStream?.(mode, {
      screen: mode,
      expectedCount,
      capture: { dwellMs: cfg.dwellMs, stabilityRadiusCm: cfg.stabilityRadiusCm, releaseRadiusCm: cfg.releaseRadiusCm, pollIntervalMs: cfg.pollIntervalMs },
      matchToleranceCm: cfg.matchToleranceCm,
      driftCheck: useDrift ? driftCfg : null,
    });
    return () => trackerRef.current.stopStream?.('screen closed');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The correction belongs to this screen only.
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      trackerRef.current.endCollect?.();
      trackerRef.current.setDriftCorrection?.(null);
      onDriftBusyChangeRef.current?.(false);
    };
  }, []);

  // Shown instead of the usual drift-check line after a round failed: the dots
  // disagreed or the phone moved while they were measured.
  const STEADY_HINT = 'Κράτα το κινητό σταθερό και κοίτα το κέντρο κάθε κουκκίδας';
  const [driftHint, setDriftHint] = useState(null);
  const onDriftFailedRef = useRef(onDriftFailed);
  onDriftFailedRef.current = onDriftFailed;
  // Rounds per check: the configured ones plus onFail.extraRounds, shown with
  // the hint. A login (friend's test, 31/10) that went on WITHOUT a correction
  // after two failed rounds placed every point 1.5-3.6 cm off; the user reset
  // the first point 6 times until a later re-check happened to succeed.
  const onFailCfg = driftCfg.onFail ?? {};
  const roundsWithRetry = (rounds) => rounds + (onFailCfg.extraRounds ?? 1);
  // How far the pose may move WHILE the dots are measured (same units as
  // recheckOnPoseChange). The friend's phone moved 6 cm between two rounds.
  const stability = {
    distanceCm: driftCfg.stability?.distanceCm ?? 1.5,
    eyeXFromCenterCm: driftCfg.stability?.eyeXCm ?? 0.8,
    eyeYFromTopCm: driftCfg.stability?.eyeYCm ?? 0.8,
    yawDeg: driftCfg.stability?.yawDeg ?? 3,
    pitchDeg: driftCfg.stability?.pitchDeg ?? 2,
    rollDeg: driftCfg.stability?.rollDeg ?? 4,
  };
  const movedSince = (ref) => {
    const m = trackerRef.current.getPoseMetrics?.();
    if (!ref || !m) return null;
    const over = Object.entries(stability).filter(
      ([k, lim]) => m[k] != null && ref[k] != null && Math.abs(m[k] - ref[k]) > lim
    );
    return over.length ? over.map(([k]) => `${k} ${(m[k] - ref[k] >= 0 ? '+' : '')}${(m[k] - ref[k]).toFixed(1)}`).join(', ') : null;
  };

  /**
   * One drift check: shows the dots, measures the UNCORRECTED landing offsets,
   * fits the correction (utils/driftFit.js).
   * @returns {{status: 'applied'|'none'|'failed'|'aborted', correction?: object}}
   *   aborted = the screen closed, or the pose lock engaged mid-check (the
   *   samples stop counting then, so the dots can't be measured).
   */
  const runDriftCheck = async ({ points, firstWarmupMs, warmupMs, rounds, label }) => {
    const t = trackerRef.current;
    const stop = () => !aliveRef.current || trackerRef.current.poseLock?.locked === true;
    t.setDriftCorrection(null); // measure the uncorrected mapping

    for (let round = 1; round <= rounds; round++) {
      const offsets = [];
      const poseAtStart = trackerRef.current.getPoseMetrics?.() ? { ...trackerRef.current.getPoseMetrics() } : null;
      let moved = null;
      for (let i = 0; i < points.length; i++) {
        const [nx, ny] = points[i];
        setDriftDot({ nx, ny, n: i + 1, total: points.length, collecting: false });
        // The first dot appears with the screen: the eye needs longer to find it.
        await wait(i === 0 ? firstWarmupMs : warmupMs);
        if (stop()) return { status: 'aborted' };
        setDriftDot({ nx, ny, n: i + 1, total: points.length, collecting: true });
        const r0 = imageRectRef.current;
        streamEvent('driftDotStart', {
          label, round, n: i + 1, nx, ny,
          tx: r0 ? r0.x + nx * r0.width : null,
          ty: r0 ? r0.y + ny * r0.height : null,
        });
        t.beginCollect();
        await wait(driftCfg.dwellMs ?? 1000);
        const samples = t.endCollect();
        streamEvent('driftDotEnd', { label, round, n: i + 1, samples: samples.length });
        if (stop()) {
          streamEvent('driftAborted', { label, round });
          return { status: 'aborted' };
        }
        // The phone / head moved while the dots were measured: the offsets
        // mix two poses and cannot be fitted. Start the round over.
        moved = driftCfg.stability?.enabled === false ? null : movedSince(poseAtStart);
        if (moved) break;
        const rect = imageRectRef.current;
        if (!rect || samples.length < (driftCfg.minSamples ?? 8)) {
          offsets.push(null);
          continue;
        }
        const tx = rect.x + nx * rect.width;
        const ty = rect.y + ny * rect.height;
        offsets.push({ tx, ty, ox: median(samples.map((p) => p.x)) - tx, oy: median(samples.map((p) => p.y)) - ty });
      }

      if (moved) {
        console.log(`[${label}] round ${round}: pose changed during the dots (${moved}) - measuring again`);
        streamEvent('driftMoved', { label, round, moved });
        setDriftHint(STEADY_HINT);
        continue;
      }
      const fmt = (o) => (o ? `(${pointsToCm(o.ox).toFixed(2)}, ${pointsToCm(o.oy).toFixed(2)})` : '(no samples)');
      const rect = imageRectRef.current;
      if (!rect) return { status: 'failed' };
      const fit = fitDriftCorrection(offsets, { top: rect.y, bottom: rect.y + rect.height }, driftCfg, pointsToCm);
      streamEvent('driftFit', {
        label, round, ok: fit.ok, reason: fit.reason ?? null, residualCm: fit.residualCm ?? null,
        maxCm: fit.maxCm ?? null, correction: fit.correction ?? null, offsets,
      });
      console.log(
        `[${label}] round ${round}: offsets cm ${offsets.map(fmt).join(' ')}` +
          (fit.correction ? ` · ${describeDrift(fit, pointsToCm)}` : ` · ${fit.reason}`)
      );
      // The model must explain the dots: a large residual means the user
      // probably wasn't looking at one of them, and the fit would be a guess.
      if (fit.ok) {
        if (fit.slopeClamped) console.log(`[${label}] vertical scale limited to maxScaleChange`);
        // A small correction is just the normal per-point error of the fit
        // (~0.5 cm, different at each spot); "correcting" it moves some
        // points closer and others further. Only a clear error is fixed.
        if (fit.maxCm < (driftCfg.minCorrectionCm ?? 0.4)) {
          console.log(`[${label}] largest correction ${fit.maxCm.toFixed(2)}cm is within normal error - no correction needed`);
          return { status: 'none' };
        }
        return { status: 'applied', correction: fit.correction };
      }
      if (round === rounds) console.log(`[${label}] dots not consistent (${fit.reason})`);
      else setDriftHint(STEADY_HINT);
    }
    return { status: 'failed' };
  };

  // Initial check: runs once per mount. Deliberately NOT keyed on driftPhase:
  // changing it would otherwise trigger this effect's cleanup.
  const driftStartedRef = useRef(false);
  useEffect(() => {
    if (!useDrift || !imageRect || driftStartedRef.current) return;
    driftStartedRef.current = true;

    (async () => {
      // the image rect must have settled, like for normal captures
      while (aliveRef.current && stableCountRef.current < 2) await wait(100);
      if (!aliveRef.current) return;
      setBusy(true);
      let res;
      do {
        // a pose lock mid-check aborts it: wait for the pose, then start over
        while (aliveRef.current && trackerRef.current.poseLock?.locked) await wait(150);
        if (!aliveRef.current) return;
        res = await runDriftCheck({
          points: driftCfg.points ?? [[0.5, 0.1], [0.5, 0.5], [0.12, 0.9], [0.88, 0.9]],
          firstWarmupMs: driftCfg.firstWarmupMs ?? 1200,
          warmupMs: driftCfg.warmupMs ?? 700,
          rounds: roundsWithRetry(driftCfg.maxRounds ?? 2),
          label: 'DriftCheck',
        });
      } while (res.status === 'aborted' && aliveRef.current);
      if (!aliveRef.current) return;
      setDriftHint(null);

      if (res.status === 'failed' && onDriftFailedRef.current && onFailCfg.recalibrate !== false) {
        // Going on without a correction would place the points wherever the
        // stale mapping puts them: ask the screen for a new calibration.
        // Stays "busy" (no captures) until the screen replaces this view.
        console.log('[DriftCheck] could not be measured - asking for a new calibration');
        streamEvent('driftFailed', { label: 'DriftCheck' });
        setDriftDot(null);
        onDriftFailedRef.current();
        return;
      }
      if (res.status === 'applied') {
        setCorrection(res.correction);
        console.log('[DriftCheck] correction applied');
      } else {
        setCorrection(null);
        if (res.status === 'failed') console.log('[DriftCheck] continuing WITHOUT correction');
      }
      snapshotPose();
      setBusy(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useDrift, imageRect != null]);

  // ---- re-checks -------------------------------------------------------------
  // The mapping moves whenever the head pose moves (the calibration multiplies
  // the eye signal ~3x, and with it every pose change). Instead of making the
  // user hold an exact pose - new users could not (median pose lock 8 s, up to
  // 53 s) - the system re-measures: a short check on a few neutral dots before
  // the next capture. Points captured before stay as they are. Two triggers:
  //  - the pose lock was released (the head left the allowed range and came
  //    back, but not to exactly the same pose: pilot, mapping moved 0.8-1.2 cm
  //    and the next point landed 1.5 cm off);
  //  - the pose drifted moderately from where the last check was measured,
  //    without reaching the pose lock (recheckOnPoseChange).
  const recheckCfg = driftCfg.recheckAfterPoseLock ?? {};
  const poseCfg = driftCfg.recheckOnPoseChange ?? {};
  const useRecheck = useDrift && recheckCfg.enabled === true;
  const usePoseRecheck = useRecheck && poseCfg.enabled === true && typeof tracker.getPoseMetrics === 'function';
  // Pose at the end of the last check, and when the last check ended.
  const poseAtCheckRef = useRef(null);
  const lastCheckEndRef = useRef(0);
  const poseRechecksRef = useRef(0);
  const snapshotPose = () => {
    const m = trackerRef.current.getPoseMetrics?.();
    poseAtCheckRef.current = m ? { ...m } : null;
    lastCheckEndRef.current = Date.now();
  };

  const startRecheck = (reason) => {
    if (driftBusyRef.current || !aliveRef.current) return;
    if (capturedRef.current.length >= expectedCount) return;
    console.log(`[DriftRecheck] starting: ${reason}`);
    streamEvent('recheckStart', { reason });
    (async () => {
      const previous = correctionRef.current;
      bufferRef.current = [];
      setDwellProgress(0);
      setBusy(true);
      const res = await runDriftCheck({
        points: recheckCfg.points ?? [[0.5, 0.1], [0.5, 0.5], [0.5, 0.9]],
        firstWarmupMs: recheckCfg.firstWarmupMs ?? 900,
        warmupMs: recheckCfg.warmupMs ?? 600,
        rounds: roundsWithRetry(recheckCfg.maxRounds ?? 2),
        label: 'DriftRecheck',
      });
      if (!aliveRef.current) return;
      setDriftHint(null);

      if (res.status === 'applied') {
        setCorrection(res.correction);
        console.log('[DriftRecheck] new correction applied');
      } else if (res.status === 'none') {
        setCorrection(null);
        console.log('[DriftRecheck] no correction needed');
      } else {
        // failed: keep what was measured before. aborted: the lock engaged
        // again - the next release starts a new re-check.
        setCorrection(previous);
        console.log(`[DriftRecheck] ${res.status} - keeping the previous correction`);
      }
      if (res.status !== 'aborted') snapshotPose();
      bufferRef.current = [];
      setBusy(false);
    })();
  };

  // Trigger 1: pose lock released.
  const lockedNow = tracker.poseLock?.locked === true;
  const prevLockedRef = useRef(lockedNow);
  useEffect(() => {
    const wasLocked = prevLockedRef.current;
    prevLockedRef.current = lockedNow;
    if (!useRecheck || !wasLocked || lockedNow) return; // only on a release
    if (driftPhase !== 'done') return; // the initial check handles its own
    startRecheck('pose lock released');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockedNow]);

  // Trigger 2: moderate pose change since the last check (held for holdMs, so
  // a glance or a blink doesn't trigger it). Capped per attempt.
  useEffect(() => {
    if (!usePoseRecheck || driftPhase !== 'done') return undefined;
    const limits = {
      distanceCm: poseCfg.distanceCm ?? 1.5,
      eyeXFromCenterCm: poseCfg.eyeXCm ?? 0.8,
      eyeYFromTopCm: poseCfg.eyeYCm ?? 0.8,
      yawDeg: poseCfg.yawDeg ?? 3,
      pitchDeg: poseCfg.pitchDeg ?? 2,
      rollDeg: poseCfg.rollDeg ?? 4,
    };
    let beyondSince = null;
    const id = setInterval(() => {
      const ref = poseAtCheckRef.current;
      const m = trackerRef.current.getPoseMetrics?.();
      if (!ref || !m || trackerRef.current.poseLock?.locked || driftBusyRef.current) {
        beyondSince = null;
        return;
      }
      if (poseRechecksRef.current >= (poseCfg.maxPerAttempt ?? 3)) return;
      if (Date.now() - lastCheckEndRef.current < (poseCfg.cooldownMs ?? 2500)) return;
      const over = Object.entries(limits).filter(
        ([k, lim]) => m[k] != null && ref[k] != null && Math.abs(m[k] - ref[k]) > lim
      );
      if (over.length === 0) {
        beyondSince = null;
        return;
      }
      const now = Date.now();
      if (beyondSince == null) beyondSince = now;
      if (now - beyondSince < (poseCfg.holdMs ?? 600)) return;
      beyondSince = null;
      poseRechecksRef.current += 1;
      const what = over.map(([k]) => `${k} ${(m[k] - ref[k] >= 0 ? '+' : '')}${(m[k] - ref[k]).toFixed(1)}`).join(', ');
      startRecheck(`pose changed since the last check (${what}) [${poseRechecksRef.current}/${poseCfg.maxPerAttempt ?? 3}]`);
    }, 150);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usePoseRecheck, driftPhase]);

  const stabilityRadius = cmToPoints(cfg.stabilityRadiusCm);
  const releaseRadius = cmToPoints(cfg.releaseRadiusCm);

  // The gaze cursor lives in window coordinates, so the image's on-screen rect
  // has to be measured in the same space before gaze can be normalised against
  // it. measureInWindow (not onLayout's local coords) is what makes this work
  // inside a modal.
  const handleImageLayout = useCallback(() => {
    requestAnimationFrame(() => {
      imageRef.current?.measureInWindow((x, y, width, height) => {
        if (!(width > 0 && height > 0)) return;
        setImageRect((prev) => {
          // The modal slides in, so an early measurement catches the view
          // mid-animation and reports a y that is too large - which would push
          // every captured point upwards. Only trust the rect once two
          // consecutive measurements agree.
          if (prev && Math.abs(prev.x - x) < 0.5 && Math.abs(prev.y - y) < 0.5) {
            stableCountRef.current += 1;
            return prev;
          }
          stableCountRef.current = 0;
          return { x, y, width, height };
        });
      });
    });
  }, []);

  // Re-measure once the box has been resized to the image aspect ratio, then
  // keep re-measuring: the modal presentation animation, rotation, or a layout
  // pass can all move the box after the first measurement.
  useEffect(() => {
    handleImageLayout();
    const id = setInterval(handleImageLayout, 400);
    return () => clearInterval(id);
  }, [boxSize.width, boxSize.height, handleImageLayout]);

  const commit = useCallback(
    (point) => {
      const next = [...capturedRef.current, point];
      if (cfg.logPoints) {
        console.log(
          `[GazeConfirm] captured #${next.length}`,
          `window(${point.x.toFixed(1)}, ${point.y.toFixed(1)})`,
          `normalized(${((point.x - imageRect.x) / imageRect.width).toFixed(4)}, ` +
            `${((point.y - imageRect.y) / imageRect.height).toFixed(4)})`
        );
      }
      streamEvent('capture', {
        n: next.length, x: point.x, y: point.y,
        nx: (point.x - imageRect.x) / imageRect.width, ny: (point.y - imageRect.y) / imageRect.height,
      });
      capturedRef.current = next;
      setCaptured(next);
      bufferRef.current = [];
      lastCaptureRef.current = point;
      setArmed(false);
      setDwellProgress(0);

      // Tells the user "this point was taken, move to the next one" without
      // showing where. Felt only by whoever holds the phone, so it gives an
      // onlooker nothing. The SAME pulse for every capture, the last one
      // included: a different one for a point that matched would turn the
      // 5-point secret into five 1-point guesses (no success/error types here).
      if (cfg.captureHaptic) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }

      if (next.length >= expectedCount) {
        const normalized = next.map((p) => ({
          x: (p.x - imageRect.x) / imageRect.width,
          y: (p.y - imageRect.y) / imageRect.height,
        }));
        // The box size travels with the points so the caller can convert
        // normalized distances back into real centimetres.
        onComplete?.(normalized, {
          boxSize: { width: imageRect.width, height: imageRect.height },
          windowPoints: next,
        });
      }
    },
    [cfg, expectedCount, imageRect, onComplete]
  );

  useEffect(() => {
    if (!imageRect) return undefined;
    if (driftPhase !== 'done') return undefined; // no captures during the drift check
    if (captured.length >= expectedCount) return undefined;

    const id = setInterval(() => {
      // Don't record anything until the measured image rect has settled,
      // otherwise points get normalised against a mid-animation position.
      if (stableCountRef.current < 2) return;

      const latest = tracker.latestRef.current;
      const now = Date.now();

      if (!latest?.valid) {
        bufferRef.current = [];
        setDwellProgress(0);
        return;
      }

      const g = { x: latest.x, y: latest.y };

      // Re-arm once the gaze has clearly left the last captured point.
      if (!armed) {
        if (
          !lastCaptureRef.current ||
          Math.hypot(g.x - lastCaptureRef.current.x, g.y - lastCaptureRef.current.y) > releaseRadius
        ) {
          setArmed(true);
        }
        return;
      }

      const buf = bufferRef.current;
      buf.push({ ...g, t: now });
      // Keep exactly one sample at least dwellMs old, so `held` reaches
      // dwellMs once the gaze has been steady that long. (Dropping every
      // sample older than dwellMs, as before, left `held` just below dwellMs:
      // with a 40 ms poll it only got there when timer jitter happened to land
      // on exactly dwellMs - captures took 0.4 s to 7 s, and a long steady
      // look could pass without one while a later glance got captured.)
      while (buf.length > 1 && now - buf[1].t >= cfg.dwellMs) buf.shift();

      if (buf.length < 3) return;

      const cx = buf.reduce((a, p) => a + p.x, 0) / buf.length;
      const cy = buf.reduce((a, p) => a + p.y, 0) / buf.length;
      const spread = Math.max(...buf.map((p) => Math.hypot(p.x - cx, p.y - cy)));

      if (spread > stabilityRadius) {
        // Gaze moved — restart the dwell rather than averaging across a saccade.
        bufferRef.current = [{ ...g, t: now }];
        setDwellProgress(0);
        return;
      }

      const held = now - buf[0].t;
      setDwellProgress(Math.min(1, held / cfg.dwellMs));

      if (held < cfg.dwellMs) return;

      // Registration: a fixation that is not on the point expected next (a
      // glance at the buttons, at another part of the photo, at a later point)
      // is ignored instead of being recorded as that point. The dwell simply
      // restarts; nothing is disarmed, so the next fixation on the right point
      // is captured normally.
      if (filterOffTarget) {
        const index = capturedRef.current.length;
        const target = expectedRef.current?.[index];
        if (target) {
          const tx = imageRect.x + target.x * imageRect.width;
          const ty = imageRect.y + target.y * imageRect.height;
          const distanceCm = pointsToCm(Math.hypot(cx - tx, cy - ty));
          if (distanceCm > offTargetToleranceCm) {
            const ign = ignoredRef.current.index === index ? ignoredRef.current : { index, count: 0, best: null };
            ign.count += 1;
            if (!ign.best || distanceCm < ign.best.distanceCm) ign.best = { x: cx, y: cy, distanceCm };
            ignoredRef.current = ign;
            const maxIgnored = cfg.maxIgnoredPerPoint;

            if (maxIgnored > 0 && ign.count >= maxIgnored) {
              console.log(
                `[GazeConfirm] #${index + 1}: no fixation within ${offTargetToleranceCm.toFixed(2)}cm ` +
                  `after ${ign.count} tries - recording the closest (${ign.best.distanceCm.toFixed(2)}cm) so the attempt is judged`
              );
              const best = ign.best;
              clearIgnored();
              setOffTargetHint(false);
              commit({ x: best.x, y: best.y });
              return;
            }

            if (cfg.logPoints) {
              console.log(
                `[GazeConfirm] ignored fixation for #${index + 1}: ` +
                  `${distanceCm.toFixed(2)}cm from the expected point (limit ${offTargetToleranceCm.toFixed(2)}cm)` +
                  (maxIgnored > 0 ? ` [${ign.count}/${maxIgnored}]` : '')
              );
            }
            streamEvent('ignoredFixation', { n: index + 1, x: cx, y: cy, distanceCm, count: ign.count });
            bufferRef.current = [];
            setDwellProgress(0);
            setOffTargetHint(true);
            clearTimeout(offTargetTimerRef.current);
            offTargetTimerRef.current = setTimeout(() => setOffTargetHint(false), 1500);
            return;
          }
        }
      }

      clearIgnored();
      setOffTargetHint(false);
      commit({ x: cx, y: cy });
    }, cfg.pollIntervalMs);

    return () => clearInterval(id);
  }, [cfg, imageRect, captured.length, armed, expectedCount, commit, releaseRadius, stabilityRadius, tracker, driftPhase, filterOffTarget, offTargetToleranceCm]);

  const undo = () => {
    streamEvent('undo', { n: capturedRef.current.length });
    clearIgnored();
    const next = capturedRef.current.slice(0, -1);
    capturedRef.current = next;
    setCaptured(next);
    bufferRef.current = [];
    lastCaptureRef.current = next[next.length - 1] ?? null;
    setArmed(true);
    setDwellProgress(0);
  };

  const reset = () => {
    streamEvent('reset', { n: capturedRef.current.length });
    clearIgnored();
    capturedRef.current = [];
    setCaptured([]);
    bufferRef.current = [];
    lastCaptureRef.current = null;
    setArmed(true);
    setDwellProgress(0);
  };

  return (
    <View style={styles.root}>
      <Text style={styles.title}>
        {title ?? 'Κοίτα τα σημεία σου με τη σειρά'}
      </Text>
      <Text style={styles.subtitle}>
        {driftPhase !== 'done'
          ? driftHint
            ? `${driftHint}${driftDot ? ` (${driftDot.n}/${driftDot.total})` : ''}`
            : `Γρήγορος έλεγχος: κοίτα την κίτρινη κουκκίδα${driftDot ? ` (${driftDot.n}/${driftDot.total})` : ''}`
          : offTargetHint
          ? `Αυτό δεν είναι το σημείο ${captured.length + 1} — κοίτα το σωστό σημείο`
          : subtitle ??
          (armed
            ? `Κράτησε το βλέμμα σου σταθερό (${captured.length + 1}/${expectedCount})`
            : 'Κοίτα αλλού για το επόμενο σημείο')}
      </Text>

      <View style={styles.imageOuter}>
        <View
          ref={imageRef}
          style={[styles.imageBox, { width: boxSize.width, height: boxSize.height }]}
          onLayout={handleImageLayout}
        >
          <Image
            source={{ uri: imageUri }}
            style={StyleSheet.absoluteFill}
            resizeMode="stretch"
          />

        {!imageRect && (
          <View style={styles.overlayCentre}>
            <ActivityIndicator />
          </View>
        )}

        {driftDot && imageRect && (
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            <View style={[StyleSheet.absoluteFill, styles.driftDim]} />
            <View
              style={[
                styles.driftDot,
                {
                  left: driftDot.nx * boxSize.width - DRIFT_DOT / 2,
                  top: driftDot.ny * boxSize.height - DRIFT_DOT / 2,
                  backgroundColor: driftDot.collecting ? '#FFD60A' : 'transparent',
                },
              ]}
            >
              <View style={[styles.driftCore, { backgroundColor: driftDot.collecting ? '#000' : '#FFD60A' }]} />
            </View>
          </View>
        )}

        {/* The tapped password points, shown only while "Δείξε σημεία" is on.
            Drawn at the box's own size (same as PointSelector), not at the
            measured window rect, because they live inside the box. */}
        {canReveal &&
          revealed &&
          driftPhase === 'done' &&
          expectedPoints.map((p, i) => (
            <View
              key={`reveal-${i}`}
              pointerEvents="none"
              style={[
                styles.revealDot,
                {
                  left: p.x * boxSize.width - DOT_SIZE / 2,
                  top: p.y * boxSize.height - DOT_SIZE / 2,
                  backgroundColor: settings.pointSelector.dotColor,
                  opacity: i < captured.length ? 0.4 : 0.9,
                },
              ]}
            >
              <Text style={styles.capturedIndex}>{i + 1}</Text>
            </View>
          ))}

        {cfg.showCapturedPoints &&
          imageRect &&
          captured.map((p, i) => (
            <View
              key={i}
              pointerEvents="none"
              style={[
                styles.capturedDot,
                {
                  left: p.x - imageRect.x - cmToPoints(settings.pointSelector.dotDiameterCm) / 2,
                  top: p.y - imageRect.y - cmToPoints(settings.pointSelector.dotDiameterCm) / 2,
                  width: cmToPoints(settings.pointSelector.dotDiameterCm),
                  height: cmToPoints(settings.pointSelector.dotDiameterCm),
                  borderRadius: cmToPoints(settings.pointSelector.dotDiameterCm) / 2,
                },
              ]}
            >
              <Text style={styles.capturedIndex}>{i + 1}</Text>
            </View>
          ))}
        </View>
      </View>

      {cfg.showProgress && (
        <View style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${dwellProgress * 100}%` }]} />
        </View>
      )}

      <View style={styles.actions}>
        <TouchableOpacity onPress={onCancel} style={styles.ghostButton}>
          <Text style={styles.ghostText}>Ακύρωση</Text>
        </TouchableOpacity>
        {showUndo && (
          <TouchableOpacity onPress={undo} disabled={!captured.length} style={styles.ghostButton}>
            <Text style={[styles.ghostText, !captured.length && styles.disabled]}>Αναίρεση</Text>
          </TouchableOpacity>
        )}
        {showReset && (
          <TouchableOpacity onPress={reset} disabled={!captured.length} style={styles.ghostButton}>
            <Text style={[styles.ghostText, !captured.length && styles.disabled]}>Επανεκκίνηση</Text>
          </TouchableOpacity>
        )}
        {canReveal && (
          <TouchableOpacity
            onPress={() => setRevealed((v) => !v)}
            disabled={driftPhase !== 'done'}
            style={styles.ghostButton}
          >
            <Text style={[styles.ghostText, driftPhase !== 'done' && styles.disabled]}>
              {revealed ? 'Κρύψε σημεία' : 'Δείξε σημεία'}
            </Text>
          </TouchableOpacity>
        )}
      </View>

    </View>
  );
}

const DRIFT_DOT = cmToPoints(1.2);
const DOT_SIZE = cmToPoints(settings.pointSelector.dotDiameterCm);

const styles = StyleSheet.create({
  revealDot: {
    position: 'absolute',
    width: DOT_SIZE,
    height: DOT_SIZE,
    borderRadius: DOT_SIZE / 2,
    borderWidth: 2,
    borderColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  driftDim: { backgroundColor: 'rgba(0,0,0,0.55)' },
  driftDot: {
    position: 'absolute', width: DRIFT_DOT, height: DRIFT_DOT, borderRadius: DRIFT_DOT / 2,
    borderWidth: 2, borderColor: '#FFD60A', alignItems: 'center', justifyContent: 'center',
  },
  driftCore: { width: 4, height: 4, borderRadius: 2 },
  root: { flex: 1, backgroundColor: '#fff' },
  title: { fontSize: 18, fontWeight: '700', textAlign: 'center', marginTop: 12, color: '#111827' },
  subtitle: { fontSize: 14, textAlign: 'center', marginTop: 4, marginBottom: 12, color: '#6b7280' },
  imageOuter: { flex: 1, alignItems: 'center', justifyContent: 'center', position: 'relative' },
  imageBox: { position: 'relative', overflow: 'hidden' },
  overlayCentre: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
  capturedDot: {
    position: 'absolute',
    backgroundColor: 'rgba(76,175,80,0.35)',
    borderWidth: 2,
    borderColor: '#2e7d32',
    alignItems: 'center',
    justifyContent: 'center',
  },
  capturedIndex: { color: '#fff', fontWeight: '700', fontSize: 12 },
  progressTrack: {
    height: 4,
    marginHorizontal: 24,
    marginTop: 10,
    backgroundColor: '#e5e7eb',
    borderRadius: 2,
    overflow: 'hidden',
  },
  progressFill: { height: 4, backgroundColor: '#4f46e5' },
  actions: { flexDirection: 'row', justifyContent: 'space-around', paddingVertical: 16 },
  ghostButton: { padding: 8 },
  ghostText: { color: '#4f46e5', fontWeight: '600', fontSize: 14 },
  disabled: { color: '#9ca3af' },
});
