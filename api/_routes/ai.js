import { applyCors } from './cors.js';

export const AI_UNAVAILABLE_MESSAGE = 'AI Coach is not available yet';

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  return res.status(503).json({
    available: false,
    comingSoon: true,
    error: AI_UNAVAILABLE_MESSAGE,
    message: AI_UNAVAILABLE_MESSAGE,
  });
}
