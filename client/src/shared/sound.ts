// Sounds made on the spot, so no sound file is needed. One audio player for the whole page: browsers only allow a
// few per page, and only let one play once the screen has been tapped, so it's unlocked by the first tap and reused
// for every sound after it (a new player per sound went quiet after a few orders, or never started on tablets).
let player: AudioContext | null = null;
function audio() {
  if (!player) { try { player = new AudioContext(); } catch { return null; } }
  if (player.state === 'suspended') void player.resume().catch(() => {});
  return player;
}
if (typeof window !== 'undefined') {
  const unlock = () => { const c = audio(); if (c?.state === 'running') { window.removeEventListener('pointerdown', unlock, true); window.removeEventListener('keydown', unlock, true); } };
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);
}

export function chime(notes = [880, 1175], volume = 0.25) {
  const c = audio();
  if (!c) return;
  try {
    notes.forEach((hz, i) => {
      const o = c.createOscillator(), g = c.createGain(), at = c.currentTime + i * .18;
      o.type = 'triangle';
      o.frequency.value = hz;
      g.gain.setValueAtTime(.0001, at);
      g.gain.exponentialRampToValueAtTime(volume, at + .02);
      g.gain.exponentialRampToValueAtTime(.0001, at + .35);
      o.connect(g).connect(c.destination);
      o.start(at); o.stop(at + .4);
    });
  } catch { /* no sound on this device */ }
}

// The kitchen's ring for a new order: loud, and twice, so it's heard over the cooking.
export function ring() {
  chime([988, 1319, 1568, 1319, 1568], 0.7);
  window.setTimeout(() => chime([988, 1319, 1568, 1319, 1568], 0.7), 1400);
}
