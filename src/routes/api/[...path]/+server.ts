import type { RequestHandler } from '@sveltejs/kit';
import { getRuntime } from '#lib/server/application/runtime.ts';
import { ApplicationError } from '#lib/server/application/demo-provider.ts';

const json = (body: unknown, init?: ResponseInit) => Response.json(body, init);

const handle: RequestHandler = async ({ request, url, locals, cookies }) => {
  try {
    if (!locals.actor) throw new ApplicationError(401, 'Local demo is disabled. Configure authenticated sessions before using this application, or set TOOLPILOT_DEMO=1 for a local demonstration.');
    if (!['GET', 'POST'].includes(request.method)) throw new ApplicationError(405, 'Method not allowed.');
    if (request.method === 'POST' && request.headers.get('origin') !== url.origin) throw new ApplicationError(403, 'Cross-origin request rejected.');
    const actor = locals.actor;
    const parts = url.pathname.split('/').filter(Boolean);
    const body = async (): Promise<Record<string, unknown>> => {
      if (!request.headers.get('content-type')?.includes('application/json')) throw new ApplicationError(415, 'Use application/json.');
      const text = await request.text();
      if (Buffer.byteLength(text) > 16 * 1024) throw new ApplicationError(413, 'Request body too large.');
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        return parsed;
      } catch { throw new ApplicationError(400, 'Enter a valid JSON object.'); }
    };
    const string = (value: unknown, label: string) => {
      if (typeof value !== 'string') throw new ApplicationError(400, `${label} must be a string.`);
      return value;
    };
    const runtime = getRuntime();
    if (parts[1] === 'session' && parts.length === 2 && request.method === 'POST') {
      const data = await body();
      if (data.role !== 'operator' && data.role !== 'administrator') throw new ApplicationError(400, 'Unknown demonstration role.');
      cookies.set('toolpilot-demo-role', data.role, { path: '/', httpOnly: true, sameSite: 'strict', secure: url.protocol === 'https:' });
      return json({ role: data.role });
    }
    if (parts[1] === 'tasks') {
      if (parts.length === 2 && request.method === 'POST') {
        const data = await body();
        return json(await runtime.start(string(data.input, 'Task'), actor, string(data.requestKey, 'Request key')), { status: 202 });
      }
      if (parts.length === 4 && parts[3] === 'context' && request.method === 'GET') return json(await runtime.context(actor, parts[2]!));
      if (parts.length === 4 && parts[3] === 'rollback' && request.method === 'POST') {
        const data = await body();
        return json(await runtime.prepareRollback(actor,parts[2]!,string(data.operationId,'Operation ID'),string(data.requestKey,'Request key')), { status:202 });
      }
      return await runtime.taskApi(request, actor);
    }
    if (parts[1] === 'workflows') {
      if (parts.length === 2 && request.method === 'GET') return json({ workflows: runtime.application.workflows(actor.userId) });
      if (parts.length === 2 && request.method === 'POST') {
        const data = await body();
        return json(await runtime.saveWorkflow(actor, string(data.taskId, 'Task ID'), string(data.name, 'Name')), { status: 201 });
      }
      if (parts.length === 4 && parts[3] === 'replay' && request.method === 'POST') {
        const workflow = runtime.application.workflow(parts[2]!, actor.userId);
        if (!workflow) throw new ApplicationError(404, 'Workflow not found.');
        const data = await body();
        return json(await runtime.start(workflow.input, actor, string(data.requestKey, 'Request key'), workflow), { status: 202 });
      }
    }
    if (parts[1] === 'compare' && parts.length === 2 && request.method === 'GET') {
      return json(await runtime.compare(actor, url.searchParams.get('left') ?? '', url.searchParams.get('right') ?? ''));
    }
    if (parts[1] === 'registry') {
      if (actor.role !== 'administrator') throw new ApplicationError(403, 'Administrator access is required.');
      if (parts.length === 2 && request.method === 'GET') return json(runtime.provider.registry());
      if (parts.length === 3 && request.method === 'POST') {
        const data = await body();
        if (parts[2] === 'preview') {
          if (data.enabled !== undefined && typeof data.enabled !== 'boolean') throw new ApplicationError(400, 'Enabled must be a boolean.');
          if (data.version !== undefined && typeof data.version !== 'string') throw new ApplicationError(400, 'Version must be a string.');
          if (data.enabled === undefined && data.version === undefined) throw new ApplicationError(400,'Choose an availability or version change.');
          return json(runtime.provider.preview(actor, string(data.tool, 'Tool'), data.enabled as boolean | undefined, data.version as string | undefined));
        }
        if (parts[2] === 'confirm') return json(runtime.provider.confirm(actor, string(data.previewId, 'Preview ID')));
        if (parts[2] === 'fixtures') return json(await runtime.provider.fixtures(actor, string(data.tool, 'Tool')));
      }
    }
    throw new ApplicationError(404, 'Route not found.');
  } catch (error) {
    if (error instanceof ApplicationError) return json({ message: error.message }, { status: error.status });
    console.error('Application request failed', error);
    return json({ message: 'The request could not be completed. Refresh to check the latest state before trying again.' }, { status: 500 });
  }
};
export const GET = handle;
export const POST = handle;
