import { dev } from '$app/env';
import type { Handle } from '@sveltejs/kit/hooks';

/** Local demonstration identities only. Real session integration is a separate handoff. */
export const handle: Handle = async ({ event, resolve }) => {
  event.locals.demo = dev || process.env.TOOLPILOT_DEMO === '1';
  if (event.locals.demo) {
    const role = event.cookies.get('toolpilot-demo-role') === 'administrator' ? 'administrator' : 'operator';
    event.locals.actor = { userId: role === 'administrator' ? 'user-admin-1' : 'user-operator-1', role };
  }
  const response = await resolve(event);
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'same-origin');
  return response;
};
