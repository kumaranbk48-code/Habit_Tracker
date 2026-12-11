import { useCallback } from 'react';

let confettiPromise = null;
async function getConfetti() {
  if (!confettiPromise) {
    confettiPromise = import('canvas-confetti').then((m) => m.default || m);
  }
  return confettiPromise;
}

export function useConfetti() {
  // Standard celebration — all habits done for the day
  const firePerfectDay = useCallback(() => {
    getConfetti().then((confetti) => {
      const duration = 2500;
      const end = Date.now() + duration;

      const frame = () => {
        confetti({
          particleCount: 3,
          angle: 60,
          spread: 55,
          origin: { x: 0 },
          colors: ['#3d7a75', '#5fae9e', '#7fd1b9', '#dcb579'],
        });
        confetti({
          particleCount: 3,
          angle: 120,
          spread: 55,
          origin: { x: 1 },
          colors: ['#3d7a75', '#5fae9e', '#7fd1b9', '#dcb579'],
        });
        if (Date.now() < end) requestAnimationFrame(frame);
      };
      frame();
    }).catch(() => {});
  }, []);

  // Milestone celebration (streak 7 / 30 / 100)
  const fireMilestone = useCallback(() => {
    getConfetti().then((confetti) => {
      const count = 200;
      const defaults = { origin: { y: 0.7 } };

      const fire = (particleRatio, opts) =>
        confetti({ ...defaults, ...opts, particleCount: Math.floor(count * particleRatio) });

      fire(0.25, { spread: 26, startVelocity: 55 });
      fire(0.2,  { spread: 60 });
      fire(0.35, { spread: 100, decay: 0.91, scalar: 0.8 });
      fire(0.1,  { spread: 120, startVelocity: 25, decay: 0.92, scalar: 1.2 });
      fire(0.1,  { spread: 120, startVelocity: 45 });
    }).catch(() => {});
  }, []);

  // Quick single habit completion pop
  const fireSmall = useCallback(() => {
    getConfetti().then((confetti) => {
      confetti({
        particleCount: 30,
        spread: 50,
        origin: { y: 0.8 },
        scalar: 0.6,
        colors: ['#3d7a75', '#5fae9e', '#7fd1b9'],
      });
    }).catch(() => {});
  }, []);

  return { firePerfectDay, fireMilestone, fireSmall };
}
