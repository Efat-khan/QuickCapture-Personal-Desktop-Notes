// A short two-note chime, generated so no sound file has to be shipped.
export function playChime() {
  try {
    const context = new AudioContext();
    [880, 1174.66].forEach((frequency, index) => {
      const start = context.currentTime + index * 0.18;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.25, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.6);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.62);
    });
    setTimeout(() => context.close(), 1200);
  } catch (error) {
    console.error('Could not play the reminder sound', error);
  }
}
