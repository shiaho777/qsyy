// ---------------------------------------------------------------- real-time equalizer (playing row)
// 读 analyser 的真实频谱驱动列表里那三根柱子,替代无限循环的假动画。
// 低频/中频/高频各取一段频点平均,平滑后写 scaleY;暂停时伏到最低。
let eqRaf = 0;
const eqSmooth = [0.18, 0.18, 0.18];
function eqFloor() {
  const eq = document.querySelector('.track.playing .eq.live');
  if (eq) eq.querySelectorAll('i').forEach(el => { el.style.transform = 'scaleY(0.18)'; });
}
function startEqLoop() {
  if (document.documentElement.classList.contains('reduce-motion') || eqRaf || !analyser || !eqFreq) return;
  const tick = () => {
    eqRaf = 0;
    if (!audioCtx || audioCtx.state !== 'running' || audio.paused) { eqFloor(); return; }
    const eq = document.querySelector('.track.playing .eq');
    if (eq) {
      eq.classList.add('live');
      analyser.getByteFrequencyData(eqFreq);
      const bars = eq.querySelectorAll('i');
      const n = eqFreq.length;
      const band = (a, b) => {
        let s = 0;
        for (let k = a; k <= b; k += 1) s += eqFreq[k] || 0;
        return s / ((b - a + 1) * 255);
      };
      // 64 bins: keep the three bars aligned with low / mid / high thirds.
      const lowEnd = Math.max(2, Math.min(n - 3, Math.floor(n * 0.16)));
      const midEnd = Math.max(lowEnd + 1, Math.min(n - 2, Math.floor(n * 0.48)));
      const highEnd = Math.max(midEnd + 1, n - 1);
      const targets = [band(1, lowEnd), band(lowEnd + 1, midEnd), band(midEnd + 1, highEnd)];
      for (let i = 0; i < 3; i += 1) {
        if (!bars[i]) break;
        const v = Math.min(1, Math.pow(targets[i], 0.75) * 1.15);
        eqSmooth[i] += (v - eqSmooth[i]) * 0.4;
        bars[i].style.transform = `scaleY(${(0.18 + eqSmooth[i] * 0.82).toFixed(3)})`;
      }
    }
    eqRaf = requestAnimationFrame(tick);
  };
  eqRaf = requestAnimationFrame(tick);
}
function stopEqLoop() {
  if (eqRaf) cancelAnimationFrame(eqRaf);
  eqRaf = 0;
  eqFloor();
}

let effectGeneration = 0;
let effectPending = false;

async function applyEffect(key) {
  const generation = ++effectGeneration;
  const signal = trackController?.signal;
  const current = () => generation === effectGeneration && !signal?.aborted;
  state.effect = key || null;
  ls.set('effect', state.effect);
  const fx = state.trackEffects.find(f => f.key === key);
  effectPending = false;
  if (!fx || !key) {
    teardownEffectChain();
    renderFxOptions();
    return;
  }
  try {
    ensureGraph();
    let config = fx.config;
    if (!config && fx.configUrl) {
      teardownEffectChain();
      effectPending = true;
      renderFxOptions();
      config = await api('/api/effect-config?url=' + encodeURIComponent(fx.configUrl), { signal });
    }
    if (!current()) return;
    const nodes = buildEffectNodes(audioCtx, config);
    if (!nodes.length) throw new Error('没有可用音效节点');
    const input = nodes[0].input || nodes[0];
    let output = nodes[0].output || nodes[0];
    for (const node of nodes.slice(1)) {
      output.connect(node.input || node);
      output = node.output || node;
    }
    output.connect(outputTap);
    teardownEffectChain();
    mediaSource.disconnect();
    mediaSource.connect(input);
    effectChain = { input, output, nodes };
    state.effectOn = true;
  } catch {
    if (!current()) return;
    teardownEffectChain();
    toast('音效加载失败，当前使用原声', 'err');
  }
  effectPending = false;
  renderFxOptions();
}

async function refreshTrackEffects(signal) {
  const t = state.queue[state.queueIndex];
  if (!t) { renderFxOptions(); return; }
  effectGeneration++;
  effectPending = false;
  state.trackEffects = state.trackEffects.filter(f => f.key !== 'intelligent');
  if (state.effect === 'intelligent') {
    teardownEffectChain();
    effectPending = true;
  } else if (state.effect && !state.effectOn && state.trackEffects.some(f => f.key === state.effect)) {
    applyEffect(state.effect);
  }
  renderFxOptions();
  try {
    const r = await api('/api/effects/' + t.id, { signal });
    if (signal.aborted) return;
    if (Array.isArray(r.effects)) state.trackEffects = r.effects;
  } catch {
    if (signal.aborted) return;
  }
  if (state.effect && (state.effect === 'intelligent' || !state.effectOn)) {
    await applyEffect(state.effect);
  } else renderFxOptions();
}

function renderFxOptions() {
  const select = $('fx-select');
  if (!select) return;
  const options = ['<option value="">原声</option>'];
  const catalog = state.trackEffects.slice();
  if (state.effect && !catalog.some(f => f.key === state.effect)) {
    catalog.push({ key: state.effect, name: state.effect === 'intelligent' ? '智能音效' : '预设音效' });
  }
  for (const fx of catalog) {
    const selected = state.effect === fx.key;
    const label = selected && effectPending ? '加载中…' : selected && !state.effectOn ? '暂用原声' : fx.name;
    options.push(`<option value="${esc(fx.key)}">${esc(label)}</option>`);
  }
  select.innerHTML = options.join('');
  select.value = state.effect || '';
  select.title = state.effect && !state.effectOn
    ? '保留音效偏好，当前使用原声。下一首会重新匹配。'
    : '智能音效按歌曲匹配，其他预设可跨歌曲使用';
}
