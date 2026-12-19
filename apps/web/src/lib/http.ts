import { projectArchivedConflict } from '@mentat/db';

export function jsonResponse(value: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('content-type', 'application/json; charset=utf-8');
  responseHeaders.set('cache-control', 'no-store');
  return new Response(JSON.stringify(value), { status, headers: responseHeaders });
}

export function errorResponse(error: string, message: string, status: number): Response {
  return jsonResponse({ error, message }, status);
}

export async function readJson(request: Request, maxBytes?: number): Promise<unknown | null> {
  try {
    if (maxBytes !== undefined && request.body) {
      if (Number(request.headers.get('content-length')) > maxBytes) return null;
      let total = 0;
      const bounded = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          total += chunk.byteLength;
          if (total > maxBytes) controller.error(new RangeError('Corpo della richiesta troppo grande.'));
          else controller.enqueue(chunk);
        },
      }));
      return await new Response(bounded).json();
    }
    return await request.json();
  } catch {
    return null;
  }
}

/** 409 for a command on an archived project: the domain constraint of R14. */
export function projectArchivedResponse(projectId: string): Response {
  const { conflictType, factId, message } = projectArchivedConflict(projectId);
  return jsonResponse({ error: 'conflict', message, conflictType, factId }, 409);
}
